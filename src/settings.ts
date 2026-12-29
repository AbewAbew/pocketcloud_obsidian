import { App, Modal, Notice, PluginSettingTab, Setting, TextComponent } from 'obsidian';
import { PocketbookCloudLoginClient } from './apiclient';
import PocketbookCloudHighlightsImporterPlugin from './main';
import { TemplatingService } from './templating';
import { ConfirmModal } from './views/ConfirmModal';
import { relativeTime } from './utils/dates';

export interface PocketbookCloudHighlightsImporterPluginSettings {
  username: string;
  shop_name: string;
  access_token: string;
  access_token_valid_until: Date;
  refresh_token: string;
  import_folder: string;
  covers_folder: string;
  sort_by: 'location' | 'date';
  filename_template: string;
  page_template: string;
  highlight_template: string;

  // Reading Tracker Settings
  enableTracking: boolean;
  dailyReadingGoalPages: number;
  estimatedPagesPerBook: number;
  yearlyGoal: number;
  showStatusBarStreak: boolean;

  // Dashboard Icon Settings
  statIconLibrary: string;
  statIconReading: string;
  statIconPages: string;
  statIconStreak: string;

  // Hardcover Integration
  hardcover_api_key: string;

  // Goodreads Integration
  goodreadsReviewsLimit: number;

  // Auto Sync
  enableAutoSync: boolean;
  autoSyncInterval: number; // in minutes

  // Cache Settings
  cacheFolder: string;

  // Appearance / Theming
  bookshelfTexture: string; // Vault path to custom texture image
  useDefaultBookshelfTexture: boolean; // true = use factory wood texture, false = use custom or none
  leatherTexture: string; // Vault path to dark leather seamless texture
  parchmentTexture: string; // Vault path to aged parchment seamless texture
  accentColor: string; // '' = theme gold
  spineStyle: 'mixed' | 'cover' | 'cloth' | 'leather';
  readingSpeedPagesPerHour: number;
  dailyReviewCount: number;

  // Status
  lastSyncResult: { at: string; books: number; newHighlights: number; failed: number } | null;
}

export const DEFAULT_SETTINGS: PocketbookCloudHighlightsImporterPluginSettings = {
  username: '',
  shop_name: '',
  access_token: '',
  access_token_valid_until: new Date(),
  refresh_token: '',
  import_folder: '',
  covers_folder: 'Attachments',
  sort_by: 'date',
  filename_template: '{{ title }}',
  page_template: TemplatingService.getDefaultPageTemplate(),
  highlight_template: TemplatingService.getDefaultHighlightTemplate(),

  enableTracking: true,
  dailyReadingGoalPages: 20,
  estimatedPagesPerBook: 300,
  yearlyGoal: 20,
  showStatusBarStreak: true,

  statIconLibrary: '',
  statIconReading: '',
  statIconPages: '',
  statIconStreak: '',

  hardcover_api_key: '',
  goodreadsReviewsLimit: 5,

  enableAutoSync: false,
  autoSyncInterval: 60,

  cacheFolder: 'PocketbookCache',

  bookshelfTexture: '',
  useDefaultBookshelfTexture: true,
  leatherTexture: '',
  parchmentTexture: '',
  accentColor: '',
  spineStyle: 'mixed',
  readingSpeedPagesPerHour: 40,
  dailyReviewCount: 5,

  lastSyncResult: null,
};

export class PocketbookCloudHighlightsImporterSettingTab extends PluginSettingTab {
  plugin: PocketbookCloudHighlightsImporterPlugin;

  constructor(app: App, plugin: PocketbookCloudHighlightsImporterPlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  private get s() {
    return this.plugin.settings;
  }

  /** Text setting bound to a string key. */
  private text(container: HTMLElement, name: string, desc: string, key: keyof PocketbookCloudHighlightsImporterPluginSettings, placeholder = '', transform: (v: string) => string = v => v) {
    return new Setting(container)
      .setName(name)
      .setDesc(desc)
      .addText(text =>
        text
          .setPlaceholder(placeholder)
          .setValue(String(this.s[key] ?? ''))
          .onChange(async value => {
            (this.s as any)[key] = transform(value);
            await this.plugin.saveSettings();
          })
      );
  }

  /** Number setting bound to a numeric key. */
  private number(container: HTMLElement, name: string, desc: string, key: keyof PocketbookCloudHighlightsImporterPluginSettings, fallback: number, min = 1) {
    return new Setting(container)
      .setName(name)
      .setDesc(desc)
      .addText(text => {
        text.inputEl.type = 'number';
        text.inputEl.min = String(min);
        text
          .setPlaceholder(String(fallback))
          .setValue(String(this.s[key] ?? fallback))
          .onChange(async value => {
            const n = parseInt(value);
            (this.s as any)[key] = Number.isFinite(n) && n >= min ? n : fallback;
            await this.plugin.saveSettings();
          });
      });
  }

  private toggle(container: HTMLElement, name: string, desc: string, key: keyof PocketbookCloudHighlightsImporterPluginSettings, after?: () => void) {
    return new Setting(container)
      .setName(name)
      .setDesc(desc)
      .addToggle(t =>
        t.setValue(Boolean(this.s[key])).onChange(async value => {
          (this.s as any)[key] = value;
          await this.plugin.saveSettings();
          after?.();
        })
      );
  }

  private stripSlash = (v: string) => v.trim().replace(/^\/+/, '').replace(/\/+$/, '');

  display(): void {
    const { containerEl } = this;
    containerEl.empty();
    containerEl.addClass('pocketbook-settings');

    this.renderAccount(containerEl);

    // ---------------- Import ----------------
    new Setting(containerEl).setName('Import').setHeading();
    this.text(containerEl, 'Notes folder', 'Where book notes with your highlights are created. Use a dedicated folder.', 'import_folder', 'Books', this.stripSlash);
    this.text(containerEl, 'Covers folder', 'Book covers are downloaded here (they are shown by the dashboard and library too).', 'covers_folder', 'Attachments', this.stripSlash);
    new Setting(containerEl)
      .setName('Sort highlights by')
      .setDesc('Order of newly imported highlights inside a note.')
      .addDropdown(d =>
        d
          .addOption('location', 'Location in book')
          .addOption('date', 'Date created')
          .setValue(this.s.sort_by)
          .onChange(async value => {
            this.s.sort_by = value as 'location' | 'date';
            await this.plugin.saveSettings();
          })
      );

    // ---------------- Templates ----------------
    new Setting(containerEl).setName('Templates').setHeading();
    containerEl.createEl('p', {
      cls: 'setting-item-description pocketbook-settings-hint',
      text: 'Liquid templates. Page fields: title, authors, isbn, year, publisher, tags, description, rating, pages, cover_url, read_url, progress, status, uploaded_at. Highlight fields: uuid, quote, note, color, created_at, view_url. Keep the %%begin-highlight-{{ uuid }}%% marker - it prevents duplicates.',
    });
    this.text(containerEl, 'File name', 'Template for the note file name (without .md).', 'filename_template', '{{ title }}');

    const templateArea = (name: string, key: 'page_template' | 'highlight_template', fallback: () => string, rows: number) => {
      new Setting(containerEl)
        .setName(name)
        .setClass('pocketbook-template-setting')
        .addExtraButton(b =>
          b
            .setIcon('rotate-ccw')
            .setTooltip('Reset to default')
            .onClick(async () => {
              if (!(await ConfirmModal.ask(this.app, { title: `Reset ${name.toLowerCase()}?`, message: 'Your custom template will be replaced by the default.', confirmText: 'Reset' }))) return;
              this.s[key] = fallback();
              await this.plugin.saveSettingsNow();
              this.display();
            })
        )
        .addTextArea(text => {
          text.setValue(this.s[key] || fallback()).onChange(async value => {
            this.s[key] = value;
            await this.plugin.saveSettings();
          });
          text.inputEl.rows = rows;
          text.inputEl.addClass('pocketbook-template-input');
        });
    };
    templateArea('Page template', 'page_template', TemplatingService.getDefaultPageTemplate, 14);
    templateArea('Highlight template', 'highlight_template', TemplatingService.getDefaultHighlightTemplate, 10);

    // ---------------- Sync ----------------
    new Setting(containerEl).setName('Automatic sync').setHeading();
    this.toggle(containerEl, 'Sync automatically', 'Import new highlights and reading progress in the background (also shortly after Obsidian starts).', 'enableAutoSync');
    this.number(containerEl, 'Sync interval (minutes)', 'How often the background sync runs (minimum 5).', 'autoSyncInterval', 60, 5);

    // ---------------- Tracker ----------------
    new Setting(containerEl).setName('Reading tracker').setHeading();
    this.toggle(containerEl, 'Track reading progress', 'Record progress on every sync for streaks, heatmap, calendar and statistics.', 'enableTracking');
    this.number(containerEl, 'Daily goal (pages)', 'Shown as a progress ring on the dashboard.', 'dailyReadingGoalPages', 20);
    this.number(containerEl, 'Yearly goal (books)', 'Books to finish this year.', 'yearlyGoal', 20);
    this.number(containerEl, 'Default pages per book', 'Used to turn percentages into pages when a book has no page count yet.', 'estimatedPagesPerBook', 300);
    this.toggle(containerEl, 'Show streak in status bar', 'Click it to open the dashboard.', 'showStatusBarStreak');
    this.number(containerEl, 'Reading speed estimate (pages/hour)', 'Used until your real speed can be measured from timed sessions (frequent auto-sync helps).', 'readingSpeedPagesPerHour', 40);
    this.number(containerEl, 'Daily highlight review', 'How many highlights the Highlights hub brings back each day.', 'dailyReviewCount', 5);

    // ---------------- Integrations ----------------
    new Setting(containerEl).setName('Book information').setHeading();
    new Setting(containerEl)
      .setName('Hardcover API key')
      .setDesc(createFragment(f => {
        f.appendText('Optional. Adds covers, descriptions and genres from ');
        f.createEl('a', { text: 'hardcover.app', href: 'https://hardcover.app/account/api' });
        f.appendText('. Paste the key including "Bearer".');
      }))
      .addText(text => {
        text.inputEl.type = 'password';
        text
          .setPlaceholder('Bearer …')
          .setValue(this.s.hardcover_api_key)
          .onChange(async value => {
            this.s.hardcover_api_key = value.trim();
            await this.plugin.saveSettings();
          });
      });
    this.number(containerEl, 'Goodreads reviews shown', 'Reviews shown at first in the book details (more can be loaded).', 'goodreadsReviewsLimit', 5);

    // ---------------- Appearance ----------------
    new Setting(containerEl).setName('Appearance').setHeading();
    new Setting(containerEl)
      .setName('Accent colour')
      .setDesc('Colour of progress bars, highlights and buttons. Reset to use the classic gold.')
      .addColorPicker(c =>
        c.setValue(this.s.accentColor || '#d4af37').onChange(async value => {
          this.s.accentColor = value;
          await this.plugin.saveSettings();
        })
      )
      .addExtraButton(b =>
        b
          .setIcon('rotate-ccw')
          .setTooltip('Classic gold')
          .onClick(async () => {
            this.s.accentColor = '';
            await this.plugin.saveSettingsNow();
            await this.plugin.applyTheme();
            this.display();
          })
      );
    new Setting(containerEl)
      .setName('Book spines')
      .setDesc('How books look in the library spine view. Spines are generated from each book\'s cover.')
      .addDropdown(d =>
        d
          .addOption('mixed', 'Mixed shelf (paperbacks, cloth, leather)')
          .addOption('cover', 'Paperback (cover art)')
          .addOption('cloth', 'Cloth hardcover')
          .addOption('leather', 'Leather bound')
          .setValue(this.s.spineStyle || 'mixed')
          .onChange(async value => {
            this.s.spineStyle = value as PocketbookCloudHighlightsImporterPluginSettings['spineStyle'];
            await this.plugin.saveSettings();
          })
      );
    this.toggle(containerEl, 'Default bookshelf texture', 'Use the built-in dark wood texture for the library.', 'useDefaultBookshelfTexture', () => this.display());
    if (!this.s.useDefaultBookshelfTexture) {
      this.text(containerEl, 'Custom bookshelf texture', 'Seamless image in your vault. Leave empty for a plain colour.', 'bookshelfTexture', 'Attachments/wood.jpg', this.stripSlash);
    }
    this.text(containerEl, 'Leather texture', 'Seamless image for the book details background. Empty = gradient.', 'leatherTexture', 'Attachments/leather.jpg', this.stripSlash);
    this.text(containerEl, 'Parchment texture', 'Seamless image for descriptions and reviews. Empty = gradient.', 'parchmentTexture', 'Attachments/parchment.jpg', this.stripSlash);

    const icons = containerEl.createEl('details', { cls: 'pocketbook-settings-details' });
    icons.createEl('summary', { text: 'Dashboard icons (optional SVG files)' });
    this.text(icons, 'Library icon', 'Optional vault path of an SVG/PNG (leave empty for built-in gold icon).', 'statIconLibrary', 'Attachments/library.svg');
    this.text(icons, 'Reading now icon', 'Optional vault path of an SVG/PNG (leave empty for built-in gold icon).', 'statIconReading', 'Attachments/reading_now.svg');
    this.text(icons, 'Pages today icon', 'Optional vault path of an SVG/PNG (leave empty for built-in gold icon).', 'statIconPages', 'Attachments/pages_today.svg');
    this.text(icons, 'Streak icon', 'Optional vault path of an SVG/PNG (leave empty for built-in gold icon).', 'statIconStreak', 'Attachments/streak.svg');

    // ---------------- Data ----------------
    new Setting(containerEl).setName('Data').setHeading();
    this.text(containerEl, 'Cache folder', 'Goodreads data, Open Library data, wishlist and the offline library list.', 'cacheFolder', 'PocketbookCache', this.stripSlash);
    new Setting(containerEl)
      .setName("Clear today's activity")
      .setDesc("Removes only today's reading entries; the next sync measures today again.")
      .addButton(b =>
        b.setButtonText('Clear today').onClick(async () => {
          const removed = await this.plugin.tracker.getDatabase().clearTodayActivities();
          this.plugin.events.trigger('data-changed');
          await this.plugin.updateStatusBar();
          new Notice(`Cleared ${removed} activit${removed === 1 ? 'y' : 'ies'} from today.`);
        })
      );
    new Setting(containerEl)
      .setName('Reset all tracking data')
      .setDesc('Deletes reading history, streaks, statistics and page counts. Your notes are not touched.')
      .addButton(b =>
        b
          .setButtonText('Reset…')
          .setWarning()
          .onClick(async () => {
            const ok = await ConfirmModal.ask(this.app, {
              title: 'Reset all tracking data?',
              message: 'All reading history, streaks, statistics and page counts will be deleted.\n\nThis cannot be undone.',
              confirmText: 'Delete everything',
              danger: true,
            });
            if (!ok) return;
            await this.plugin.tracker.getDatabase().resetAll();
            this.plugin.events.trigger('data-changed');
            await this.plugin.updateStatusBar();
            new Notice('All tracking data has been reset.');
          })
      );
  }

  private renderAccount(containerEl: HTMLElement) {
    new Setting(containerEl).setName('Pocketbook Cloud account').setHeading();

    const loggedIn = Boolean(this.s.access_token || this.s.refresh_token);
    const status = containerEl.createDiv({ cls: `pocketbook-account-card ${loggedIn ? 'is-connected' : 'is-disconnected'}` });
    const dot = status.createDiv({ cls: 'pocketbook-account-dot' });
    dot.setAttr('aria-hidden', 'true');
    const info = status.createDiv({ cls: 'pocketbook-account-info' });
    if (loggedIn) {
      info.createDiv({ cls: 'pocketbook-account-title', text: `Connected${this.s.shop_name ? ` via ${this.s.shop_name}` : ''}` });
      info.createDiv({ cls: 'pocketbook-account-sub', text: this.s.username });
      const last = this.s.lastSyncResult;
      info.createDiv({
        cls: 'pocketbook-account-sub',
        text: last
          ? `Last sync ${relativeTime(last.at)} · ${last.books} books · ${last.newHighlights} new highlights${last.failed ? ` · ${last.failed} failed` : ''}`
          : 'Not synced yet',
      });
    } else {
      info.createDiv({ cls: 'pocketbook-account-title', text: 'Not connected' });
      info.createDiv({ cls: 'pocketbook-account-sub', text: 'Enter your e-mail and log in to start importing.' });
    }

    this.text(containerEl, 'E-mail', 'The address you use for Pocketbook Cloud.', 'username', 'reader@example.com', v => v.trim());

    let shopField: TextComponent | null = null;
    const auth = new Setting(containerEl).setName(loggedIn ? 'Session' : 'Log in').setDesc('Your password is only used to log in and is never stored.');
    auth.addButton(b =>
      b
        .setButtonText(loggedIn ? 'Log in again' : 'Log in')
        .setCta()
        .onClick(() => {
          if (!this.s.username) {
            new Notice('Enter your e-mail address first.');
            return;
          }
          new PocketbookCloudHighlightsImporterPasswordInput(this.app, this.s.username, async password => {
            const client = new PocketbookCloudLoginClient(this.plugin, this.s.username, password, this.s.shop_name, null, null, new Date());
            await client.login(); // throws -> shown in the modal
            await this.plugin.saveSettingsNow();
            shopField?.setValue(this.s.shop_name);
            new Notice('✅ Logged in to Pocketbook Cloud');
            this.display();
          }).open();
        })
    );
    if (loggedIn) {
      auth.addButton(b =>
        b.setButtonText('Sync now').onClick(async () => {
          b.setDisabled(true).setButtonText('Syncing…');
          await this.plugin.syncNow();
          this.display();
        })
      );
      auth.addExtraButton(b =>
        b
          .setIcon('log-out')
          .setTooltip('Log out')
          .onClick(async () => {
            this.s.access_token = '';
            this.s.refresh_token = '';
            this.s.access_token_valid_until = new Date(0);
            await this.plugin.saveSettingsNow();
            new Notice('Logged out of Pocketbook Cloud');
            this.display();
          })
      );
    }

    const shop = new Setting(containerEl)
      .setName('Shop')
      .setDesc('Filled in automatically when you log in. Only change it if logging in picks the wrong shop.')
      .addText(text => {
        shopField = text;
        text.setValue(this.s.shop_name).onChange(async value => {
          this.s.shop_name = value;
          await this.plugin.saveSettings();
        });
      });
    shop.settingEl.addClass('pocketbook-setting-minor');
  }
}

export class PocketbookCloudHighlightsImporterPasswordInput extends Modal {
  private password = '';

  constructor(app: App, private username: string, private onSubmit: (password: string) => Promise<void>) {
    super(app);
  }

  onOpen() {
    const { contentEl, titleEl } = this;
    this.modalEl.addClass('pocketbook-login-modal');
    titleEl.setText('Log in to Pocketbook Cloud');
    contentEl.createEl('p', { cls: 'setting-item-description', text: `${this.username} · your password is not stored.` });

    const error = contentEl.createDiv({ cls: 'pocketbook-login-error' });
    let submitBtn: HTMLButtonElement;

    const submit = async () => {
      if (!this.password) return;
      error.empty();
      submitBtn.disabled = true;
      submitBtn.setText('Logging in…');
      try {
        await this.onSubmit(this.password);
        this.close();
      } catch (e) {
        error.setText(e instanceof Error ? e.message : String(e));
        submitBtn.disabled = false;
        submitBtn.setText('Log in');
      }
    };

    new Setting(contentEl).setName('Password').addText(text => {
      text.inputEl.type = 'password';
      text.inputEl.autocomplete = 'current-password';
      text.onChange(value => (this.password = value));
      text.inputEl.addEventListener('keydown', e => {
        if (e.key === 'Enter') {
          e.preventDefault();
          submit();
        }
      });
      window.setTimeout(() => text.inputEl.focus(), 50);
    });

    new Setting(contentEl).addButton(btn => {
      submitBtn = btn.buttonEl;
      btn.setButtonText('Log in').setCta().onClick(submit);
    });
  }

  onClose() {
    this.contentEl.empty();
  }
}
