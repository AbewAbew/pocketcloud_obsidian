import { Events, Notice, Plugin, TFile } from 'obsidian';
import { PocketbookCloudHighlightsImporter } from './import';
import { DEFAULT_SETTINGS, PocketbookCloudHighlightsImporterPluginSettings, PocketbookCloudHighlightsImporterSettingTab } from './settings';
import { ReadingTracker } from './tracker/ReadingTracker';
import { DashboardView, DASHBOARD_VIEW_TYPE } from './views/DashboardView';
import { PrefetchService } from './services/PrefetchService';
import { CoverService } from './services/CoverService';
import { GoodreadsClient } from './goodreads';
import { LibraryModal } from './views/LibraryModal';
import { AddBookModal } from './views/AddBookModal';
import { firstAuthor } from './utils/books';
import { HighlightIndex } from './services/HighlightIndex';
import { HighlightsView, HIGHLIGHTS_VIEW_TYPE } from './views/HighlightsView';

export default class PocketbookCloudHighlightsImporterPlugin extends Plugin {
  settings: PocketbookCloudHighlightsImporterPluginSettings;
  importer: PocketbookCloudHighlightsImporter;
  tracker: ReadingTracker;
  goodreads: GoodreadsClient; // Shared Instance
  prefetchService: PrefetchService;
  covers: CoverService;
  highlights: HighlightIndex;
  /** 'sync-start' | 'sync-progress' (text) | 'sync-end' (result|null) | 'data-changed' */
  events = new Events();

  private statusBarItem: HTMLElement | null = null;
  private syncIntervalId: number | null = null;
  private saveTimer: number | null = null;
  private appliedTheme = '';

  async onload() {
    await this.loadSettings();

    this.goodreads = new GoodreadsClient(this.app, this);
    await this.goodreads.loadSearchIndex();

    this.covers = new CoverService(this.app, this);
    this.highlights = new HighlightIndex(this.app, this);
    this.importer = new PocketbookCloudHighlightsImporter(this.app, this, this.settings);
    this.tracker = new ReadingTracker(this.app, this);
    this.prefetchService = new PrefetchService(this.app, this);

    await this.tracker.initialize();

    this.registerView(DASHBOARD_VIEW_TYPE, leaf => new DashboardView(leaf, this));
    this.registerView(HIGHLIGHTS_VIEW_TYPE, leaf => new HighlightsView(leaf, this));
    this.registerEvent(this.events.on('sync-end', () => this.highlights.invalidate()) as any);

    this.addCommand({
      id: 'open-highlights-hub',
      name: 'Open highlights hub (search & daily review)',
      callback: () => this.activateHighlightsView(),
    });

    this.addCommand({
      id: 'perform-import',
      name: 'Sync now (import highlights & reading progress)',
      callback: () => this.syncNow(),
    });
    this.addCommand({
      id: 'open-reading-dashboard',
      name: 'Open reading dashboard',
      callback: () => this.activateDashboardView(),
    });
    this.addCommand({
      id: 'open-library',
      name: 'Open library',
      callback: () => new LibraryModal(this.app, this, this.tracker.getCachedBooks()).open(),
    });
    this.addCommand({
      id: 'add-to-wishlist',
      name: 'Find a book and add it to the wishlist',
      callback: () => new AddBookModal(this.app, this).open(),
    });
    this.addCommand({
      id: 'clear-reading-activity',
      name: 'Clear recent activity log',
      callback: async () => {
        await this.tracker.getDatabase().clearActivities();
        this.events.trigger('data-changed');
        new Notice('Recent activity cleared!');
      },
    });
    this.addCommand({
      id: 'reset-tracking-data',
      name: 'Reset all tracking data',
      callback: async () => {
        await this.tracker.getDatabase().resetAll();
        this.events.trigger('data-changed');
        new Notice('All tracking data has been reset!');
      },
    });

    this.addRibbonIcon('book-open', 'Reading dashboard', () => this.activateDashboardView());
    this.addRibbonIcon('highlighter', 'Highlights hub', () => this.activateHighlightsView());

    this.refreshStatusBarVisibility();
    this.addSettingTab(new PocketbookCloudHighlightsImporterSettingTab(this.app, this));

    this.app.workspace.onLayoutReady(async () => {
      await this.applyTheme();
      // Let Obsidian settle, then sync in the background (auto-sync) and warm the metadata cache
      window.setTimeout(async () => {
        if (this.settings.enableAutoSync && this.settings.access_token) {
          await this.importer.importHighlights({ silent: true }).catch(e => console.warn('[Pocketbook] Startup sync failed:', e));
        }
        this.triggerLibraryPrefetch();
      }, 5000);
    });

    this.configureAutoSync();
  }

  async onunload() {
    await this.saveCache();
    this.tracker?.destroy();
    if (this.saveTimer) {
      window.clearTimeout(this.saveTimer);
      await this.saveData(this.settings);
    }
  }

  /** Manual sync with visible progress. */
  async syncNow() {
    if (!this.settings.access_token && !this.settings.refresh_token) {
      new Notice('Log in to Pocketbook Cloud in the plugin settings first.');
      return;
    }
    try {
      await this.importer.importHighlights();
    } catch {
      // the importer already shows the error
    }
  }

  async saveCache() {
    if (this.goodreads) await this.goodreads.saveSearchIndex();
  }

  async activateDashboardView() {
    const { workspace } = this.app;
    let leaf = workspace.getLeavesOfType(DASHBOARD_VIEW_TYPE)[0];
    if (!leaf) {
      const rightLeaf = workspace.getRightLeaf(false);
      if (rightLeaf) {
        await rightLeaf.setViewState({ type: DASHBOARD_VIEW_TYPE, active: true });
        leaf = rightLeaf;
      }
    }
    if (leaf) workspace.revealLeaf(leaf);
  }

  /** Highlights hub opens as a tab in the main area (it is a reading space, not a sidebar). */
  async activateHighlightsView() {
    const { workspace } = this.app;
    let leaf = workspace.getLeavesOfType(HIGHLIGHTS_VIEW_TYPE)[0];
    if (!leaf) {
      leaf = workspace.getLeaf('tab');
      await leaf.setViewState({ type: HIGHLIGHTS_VIEW_TYPE, active: true });
    }
    workspace.revealLeaf(leaf);
  }

  async updateStatusBar() {
    if (!this.statusBarItem) return;
    try {
      this.statusBarItem.setText(await this.tracker.getStatusBarText());
    } catch (e) {
      this.statusBarItem.setText('📚');
    }
  }

  private refreshStatusBarVisibility() {
    if (this.settings.showStatusBarStreak && !this.statusBarItem) {
      this.statusBarItem = this.addStatusBarItem();
      this.statusBarItem.addClass('mod-clickable', 'pocketbook-status-bar');
      this.statusBarItem.setAttr('aria-label', 'Open reading dashboard');
      this.statusBarItem.addEventListener('click', () => this.activateDashboardView());
      this.updateStatusBar();
    } else if (!this.settings.showStatusBarStreak && this.statusBarItem) {
      this.statusBarItem.remove();
      this.statusBarItem = null;
    }
  }

  async loadSettings() {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
    // this gets serialized as a string under the hood - this is to restore it to a Date object
    this.settings.access_token_valid_until = new Date(this.settings.access_token_valid_until);
  }

  /**
   * Persist settings. Cheap and debounced: called on every keystroke in the settings tab.
   * (Earlier versions rebuilt the importer and tracker here, leaking file watchers.)
   */
  async saveSettings() {
    if (this.saveTimer) window.clearTimeout(this.saveTimer);
    this.saveTimer = window.setTimeout(async () => {
      this.saveTimer = null;
      await this.saveData(this.settings);
      this.refreshStatusBarVisibility();
      this.configureAutoSync();
      await this.applyTheme();
      this.events.trigger('data-changed');
    }, 400);
  }

  /** Save immediately (login tokens etc.). */
  async saveSettingsNow() {
    if (this.saveTimer) {
      window.clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    await this.saveData(this.settings);
    this.refreshStatusBarVisibility();
    this.configureAutoSync();
  }

  private autoSyncConfig = '';

  configureAutoSync() {
    const minutes = Math.max(this.settings.autoSyncInterval || 60, 5);
    const config = this.settings.enableAutoSync ? String(minutes) : 'off';
    if (config === this.autoSyncConfig) return;
    this.autoSyncConfig = config;

    if (this.syncIntervalId !== null) {
      window.clearInterval(this.syncIntervalId);
      this.syncIntervalId = null;
    }
    if (!this.settings.enableAutoSync) return;

    this.syncIntervalId = window.setInterval(() => {
      this.importer.importHighlights({ silent: true }).catch(err => console.error('[Pocketbook] Auto-sync failed:', err));
    }, minutes * 60 * 1000);
    this.registerInterval(this.syncIntervalId);
  }

  /**
   * Apply theme settings (bookshelf / leather / parchment textures) as CSS variables.
   */
  async applyTheme() {
    const s = this.settings;
    const signature = [s.useDefaultBookshelfTexture, s.bookshelfTexture, s.leatherTexture, s.parchmentTexture, s.accentColor].join('|');
    if (signature === this.appliedTheme) return;
    this.appliedTheme = signature;

    const root = document.documentElement;
    if (s.useDefaultBookshelfTexture) {
      root.style.removeProperty('--wood-texture');
    } else if (s.bookshelfTexture) {
      await this.loadTextureAsVariable(root, s.bookshelfTexture, '--wood-texture', null);
    } else {
      root.style.setProperty('--wood-texture', 'none');
    }
    await this.loadTextureAsVariable(root, s.leatherTexture, '--leather-texture', 'none');
    await this.loadTextureAsVariable(root, s.parchmentTexture, '--parchment-texture', 'none');

    if (s.accentColor) root.style.setProperty('--pb-accent', s.accentColor);
    else root.style.removeProperty('--pb-accent');
  }

  /** Load a vault image as a CSS custom property. Uses the vault resource URL (no huge base64 strings). */
  private async loadTextureAsVariable(root: HTMLElement, vaultPath: string, cssVar: string, fallback: string | null): Promise<void> {
    const reset = () => (fallback === null ? root.style.removeProperty(cssVar) : root.style.setProperty(cssVar, fallback));
    if (!vaultPath) return void reset();
    const file = this.app.vault.getAbstractFileByPath(vaultPath);
    if (file instanceof TFile) {
      root.style.setProperty(cssVar, `url("${this.app.vault.getResourcePath(file)}")`);
    } else {
      console.warn(`[Pocketbook] Texture file not found for ${cssVar}:`, vaultPath);
      reset();
    }
  }

  /** Queue library books for Goodreads metadata pre-fetching (uses the cached book list). */
  async triggerLibraryPrefetch() {
    try {
      let books = this.tracker.getCachedBooks();
      if (books.length === 0 && this.settings.access_token) books = await this.importer.api_client.getBooks();
      const limit = Math.min(books.length, 100);
      for (let i = 0; i < limit; i++) {
        this.prefetchService.addToQueue(books[i].title, firstAuthor(books[i]) || 'Unknown', 1);
      }
    } catch (e) {
      console.warn('[Pocketbook] Prefetch failed to get library:', e);
    }
  }
}
