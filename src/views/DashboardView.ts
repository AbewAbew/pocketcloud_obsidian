import { ItemView, Notice, TFile, WorkspaceLeaf, setIcon } from 'obsidian';
import PocketbookCloudHighlightsImporterPlugin from '../main';
import { DashboardStats, BookWithProgress } from '../tracker/ReadingStats';
import { ReadingActivity } from '../tracker/ReadingDatabase';
import { LibraryModal } from './LibraryModal';
import { BookDetailModal } from './BookDetailModal';
import { CompletedBooksModal } from './CompletedBooksModal';
import { generateReadingAnalytics, ReadingAnalytics, getHeatmapData, getCalendarData, CalendarBookEntry } from '../tracker/ReadingAnalytics';
import { greeting, localDateString, relativeTime } from '../utils/dates';
import type { SyncResult } from '../import';
import { computeInsights, ReadingInsights } from '../tracker/ReadingInsights';
import { barChart } from './charts';

export const DASHBOARD_VIEW_TYPE = 'pocketbook-reading-dashboard';

const MONTHS_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const MONTHS_LONG = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

type IconType = 'library' | 'reading' | 'pages' | 'streak';

/**
 * Reading Dashboard - reading statistics, progress, heatmap/calendar and highlights.
 */
export class DashboardView extends ItemView {
  private plugin: PocketbookCloudHighlightsImporterPlugin;
  private calendarMode = false;
  private calendarYear = new Date().getFullYear();
  private calendarMonth = new Date().getMonth();
  private rendering = false;
  private renderQueued = false;
  private syncButton: HTMLButtonElement | null = null;
  private syncStatusEl: HTMLElement | null = null;

  constructor(leaf: WorkspaceLeaf, plugin: PocketbookCloudHighlightsImporterPlugin) {
    super(leaf);
    this.plugin = plugin;
  }

  getViewType(): string {
    return DASHBOARD_VIEW_TYPE;
  }

  getDisplayText(): string {
    return 'Reading dashboard';
  }

  getIcon(): string {
    return 'book-open';
  }

  async onOpen(): Promise<void> {
    this.contentEl.addClass('reading-dashboard', 'pb-dashboard');

    // Live updates from the sync engine
    this.registerEvent(this.plugin.events.on('sync-start', () => this.setSyncing(true)));
    this.registerEvent(this.plugin.events.on('sync-progress', (text: string) => this.syncStatusEl?.setText(text.replace(/^📚\s*/, ''))));
    this.registerEvent(
      this.plugin.events.on('sync-end', (_result: SyncResult | null) => {
        this.setSyncing(false);
        this.render();
      })
    );
    this.registerEvent(this.plugin.events.on('data-changed', () => this.render()));

    // Keep relative times and "today" fresh
    this.registerInterval(window.setInterval(() => this.render(), 10 * 60 * 1000));

    await this.render();

    // First run after install (no cached library yet): fetch in the background
    if (this.plugin.tracker.getCachedBooks().length === 0 && this.plugin.settings.access_token && !this.plugin.importer.isRunning) {
      this.plugin.importer.importHighlights({ silent: true }).catch(() => undefined);
    }
  }

  async onClose(): Promise<void> {
    this.contentEl.empty();
  }

  private setSyncing(syncing: boolean) {
    if (this.syncButton) {
      this.syncButton.toggleClass('is-syncing', syncing);
      this.syncButton.disabled = syncing;
      const label = this.syncButton.querySelector('.pb-sync-label');
      label?.setText(syncing ? 'Syncing…' : 'Sync');
    }
    if (this.syncStatusEl) {
      this.syncStatusEl.toggleClass('is-visible', syncing);
      if (syncing) this.syncStatusEl.setText('Connecting to Pocketbook Cloud…');
    }
  }

  /**
   * Render the dashboard. Builds off-screen and swaps in one go (no flicker, keeps scroll position).
   */
  async render(): Promise<void> {
    if (this.rendering) {
      this.renderQueued = true;
      return;
    }
    this.rendering = true;
    try {
      const root = createDiv({ cls: 'pb-dashboard-inner' });
      await this.build(root);
      const scroll = this.contentEl.scrollTop;
      this.contentEl.empty();
      this.contentEl.appendChild(root);
      this.contentEl.scrollTop = scroll;
      this.setSyncing(this.plugin.importer.isRunning);
    } catch (e) {
      console.error('[Dashboard] Error:', e);
      this.contentEl.empty();
      const err = this.contentEl.createDiv({ cls: 'pb-empty-state' });
      err.createEl('h3', { text: 'Could not load your reading data' });
      err.createEl('p', { text: e instanceof Error ? e.message : String(e) });
    } finally {
      this.rendering = false;
      if (this.renderQueued) {
        this.renderQueued = false;
        this.render();
      }
    }
  }

  private async build(root: HTMLElement): Promise<void> {
    const tracker = this.plugin.tracker;
    const settings = this.plugin.settings;

    this.renderHeader(root);

    const books = tracker.getCachedBooks();
    const loggedIn = Boolean(settings.access_token || settings.refresh_token);
    if (books.length === 0) {
      const empty = root.createDiv({ cls: 'pb-empty-state' });
      setIcon(empty.createDiv({ cls: 'pb-empty-icon' }), 'library');
      if (!loggedIn) {
        empty.createEl('h3', { text: 'Connect your Pocketbook Cloud' });
        empty.createEl('p', { text: 'Log in once in the plugin settings - your library, progress and highlights will appear here.' });
        const btn = empty.createEl('button', { cls: 'mod-cta', text: 'Open settings' });
        btn.addEventListener('click', () => {
          (this.app as any).setting?.open();
          (this.app as any).setting?.openTabById(this.plugin.manifest.id);
        });
      } else {
        empty.createEl('h3', { text: 'Fetching your library…' });
        empty.createEl('p', { text: 'This only takes a moment the first time.' });
      }
      return;
    }

    const stats = await tracker.getDashboardStats();
    const currentlyReading = await tracker.getCurrentlyReadingWithCovers();
    const analytics = await generateReadingAnalytics(
      tracker.getDatabase(),
      settings.estimatedPagesPerBook || 300,
      settings.covers_folder || 'Attachments',
      (bookId: string) => tracker.getCoverUrlForBook(bookId)
    );

    this.renderStats(root, stats, books.length);
    await this.renderYearGoal(root);
    await this.renderCurrentlyReading(root, currentlyReading);
    this.renderHeatmapSection(root, analytics);
    await this.renderPace(root, currentlyReading);
    await this.renderActivity(root);
    this.renderReadingStats(root, analytics);
    await this.renderSparkOfMemory(root);

    const lastSync = await tracker.getLastSync();
    root.createDiv({ cls: 'pb-footer', text: lastSync ? `Last synced ${relativeTime(lastSync)} · ${new Date(lastSync).toLocaleString()}` : 'Not synced yet' });
  }

  // ------------------------------------------------------------------ header

  private renderHeader(root: HTMLElement) {
    const header = root.createDiv({ cls: 'pb-header' });
    const titles = header.createDiv({ cls: 'pb-header-titles' });
    titles.createDiv({ cls: 'pb-greeting', text: greeting() });
    titles.createEl('h2', { cls: 'pb-title', text: 'Reading Dashboard' });

    const actions = header.createDiv({ cls: 'pb-header-actions' });
    this.syncButton = actions.createEl('button', { cls: 'pb-sync-btn', attr: { 'aria-label': 'Sync with Pocketbook Cloud' } });
    setIcon(this.syncButton.createSpan({ cls: 'pb-sync-icon' }), 'refresh-cw');
    this.syncButton.createSpan({ cls: 'pb-sync-label', text: 'Sync' });
    this.syncButton.addEventListener('click', () => this.plugin.syncNow());

    const library = actions.createEl('button', { cls: 'pb-icon-btn', attr: { 'aria-label': 'Open library' } });
    setIcon(library, 'library');
    library.addEventListener('click', () => new LibraryModal(this.app, this.plugin, this.plugin.tracker.getCachedBooks()).open());

    this.syncStatusEl = root.createDiv({ cls: 'pb-sync-status' });
  }

  // ------------------------------------------------------------------ stat cards

  private renderStats(root: HTMLElement, stats: DashboardStats, libraryCount: number) {
    const section = root.createDiv({ cls: 'pb-section' });
    section.createEl('h3', { cls: 'pb-section-title', text: 'Reading Stats' });
    const grid = section.createDiv({ cls: 'pb-stat-grid' });

    const library = this.statCard(grid, { value: String(libraryCount), label: 'My library', icon: '📚', iconType: 'library', hint: 'Open library' });
    library.addEventListener('click', () => new LibraryModal(this.app, this.plugin, this.plugin.tracker.getCachedBooks()).open());

    this.statCard(grid, { value: String(stats.currentlyReading), label: 'Reading now', icon: '📕', iconType: 'reading' });

    const goal = this.plugin.settings.dailyReadingGoalPages || 20;
    const pages = this.statCard(grid, { value: `${stats.estimatedPagesToday}`, label: 'Pages today', icon: '📄', iconType: 'pages' });
    const pct = Math.min(100, Math.round((stats.estimatedPagesToday / goal) * 100));
    const meter = pages.createDiv({ cls: 'pb-mini-meter', attr: { title: `${stats.estimatedPagesToday} of ${goal} pages` } });
    meter.createDiv({ cls: 'pb-mini-meter-fill' }).style.width = `${pct}%`;
    pages.createDiv({ cls: 'pb-stat-sub', text: pct >= 100 ? 'Daily goal reached ✓' : `Goal ${goal}` });
    if (pct >= 100) pages.addClass('is-complete');

    const streak = this.statCard(grid, { value: String(stats.currentStreak), label: stats.currentStreak === 1 ? 'Day streak' : 'Day streak', icon: '🔥', iconType: 'streak' });
    streak.createDiv({ cls: 'pb-stat-sub', text: stats.longestStreak > 0 ? `Best ${stats.longestStreak}` : 'Read today to start' });
    if (stats.currentStreak === 0) streak.addClass('is-idle');
  }

  private statCard(
    container: HTMLElement,
    data: { value: string; label: string; icon: string; iconType: IconType; hint?: string }
  ): HTMLElement {
    const card = container.createDiv({ cls: 'pb-stat-card' });
    if (data.hint) {
      card.addClass('is-clickable');
      card.setAttr('role', 'button');
      card.setAttr('tabindex', '0');
      card.setAttr('aria-label', data.hint);
      card.addEventListener('keydown', e => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          card.click();
        }
      });
    }
    const icon = card.createDiv({ cls: 'pb-stat-icon' });
    this.loadStatIcon(icon, data.iconType, data.icon);
    card.createDiv({ cls: 'pb-stat-value', text: data.value });
    card.createDiv({ cls: 'pb-stat-label', text: data.label });
    return card;
  }

  /** Custom SVG/PNG from the vault (settings), otherwise the emoji. */
  private loadStatIcon(container: HTMLElement, type: IconType, fallbackEmoji: string): void {
    const s = this.plugin.settings;
    const paths: Record<IconType, string> = {
      library: s.statIconLibrary,
      reading: s.statIconReading,
      pages: s.statIconPages,
      streak: s.statIconStreak,
    };
    const file = paths[type] ? this.app.vault.getAbstractFileByPath(paths[type]) : null;
    if (file instanceof TFile) {
      container.createEl('img', { cls: 'pb-stat-icon-img', attr: { src: this.app.vault.getResourcePath(file), alt: '' } });
    } else {
      container.createSpan({ cls: 'pb-stat-emoji', text: fallbackEmoji });
    }
  }

  // ------------------------------------------------------------------ year goal

  private async renderYearGoal(root: HTMLElement) {
    const year = new Date().getFullYear();
    const goal = this.plugin.settings.yearlyGoal || 20;
    const finished = await this.plugin.tracker.getDatabase().getBooksFinishedInYear(year);
    const now = new Date();
    const dayOfYear = Math.floor((now.getTime() - new Date(year, 0, 1).getTime()) / 864e5) + 1;
    const expected = (goal * dayOfYear) / 365;
    const pct = Math.min(100, (finished / goal) * 100);

    const bar = root.createDiv({ cls: 'pb-year-goal is-clickable', attr: { role: 'button', tabindex: '0', 'aria-label': 'Show finished books' } });
    const top = bar.createDiv({ cls: 'pb-year-goal-top' });
    top.createSpan({ cls: 'pb-year-goal-title', text: `${year} reading goal` });
    top.createSpan({ cls: 'pb-year-goal-count', text: `${finished} / ${goal} books` });
    const track = bar.createDiv({ cls: 'pb-progress' });
    track.createDiv({ cls: 'pb-progress-fill' }).style.width = `${pct}%`;
    const marker = track.createDiv({ cls: 'pb-progress-marker', attr: { title: 'Where you would be on an even pace' } });
    marker.style.left = `${Math.min(100, (expected / goal) * 100)}%`;
    const diff = finished - expected;
    bar.createDiv({
      cls: 'pb-year-goal-pace',
      text:
        finished >= goal
          ? '🎉 Goal reached!'
          : diff >= 0.5
            ? `${Math.floor(diff)} book${Math.floor(diff) === 1 ? '' : 's'} ahead of pace`
            : diff <= -0.5
              ? `${Math.ceil(-diff)} book${Math.ceil(-diff) === 1 ? '' : 's'} behind pace · ${Math.max(0, goal - finished)} to go`
              : 'Right on track',
    });

    const open = async () => {
      const completed = await this.plugin.tracker.getCompletedBooks();
      new CompletedBooksModal(this.app, this.plugin, completed).open();
    };
    bar.addEventListener('click', open);
    bar.addEventListener('keydown', e => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        open();
      }
    });
  }

  // ------------------------------------------------------------------ currently reading

  private async renderCurrentlyReading(root: HTMLElement, books: BookWithProgress[]) {
    const section = root.createDiv({ cls: 'pb-section' });
    const head = section.createDiv({ cls: 'pb-section-head' });
    head.createEl('h3', { cls: 'pb-section-title', text: 'Currently Reading' });
    if (books.length > 0) head.createSpan({ cls: 'pb-section-count', text: String(books.length) });

    if (books.length === 0) {
      section.createDiv({ cls: 'pb-empty-inline', text: 'Nothing in progress - open a book on your Pocketbook and it will show up here.' });
      return;
    }

    const list = section.createDiv({ cls: 'pb-reading-list' });
    const lastRead = this.lastReadByBook();

    for (const book of books) {
      const card = list.createDiv({ cls: 'pb-reading-card', attr: { role: 'button', tabindex: '0', 'aria-label': `Open details for ${book.title}` } });

      const cover = card.createDiv({ cls: 'pb-reading-cover' });
      this.plugin.covers.render(cover, book.title, book.coverUrl);

      const body = card.createDiv({ cls: 'pb-reading-body' });
      const titleRow = body.createDiv({ cls: 'pb-reading-title-row' });
      titleRow.createDiv({ cls: 'pb-reading-title', text: book.title });
      const pageEditor = titleRow.createDiv({ cls: 'pb-page-editor' });
      this.renderPageCountEditor(pageEditor, book.bookId, book.title);
      if (book.authors) body.createDiv({ cls: 'pb-reading-author', text: book.authors });

      const progress = body.createDiv({ cls: 'pb-progress-row' });
      const track = progress.createDiv({ cls: 'pb-progress' });
      track.createDiv({ cls: 'pb-progress-fill' }).style.width = `${book.progress}%`;
      const shown = Number.isInteger(book.progress) ? book.progress : book.progress.toFixed(1);
      progress.createDiv({ cls: 'pb-progress-pct', text: `${shown}%` });

      const meta: string[] = [];
      if (book.pageCount && book.currentPage !== undefined) meta.push(`Page ${book.currentPage} of ${book.pageCount}`);
      const days = await this.plugin.tracker.getDaysToFinish(book.bookId, book.progress);
      if (days !== null && days > 0 && days <= 90) meta.push(days <= 1 ? 'could finish today' : `~${days} days left at your pace`);
      const last = lastRead.get(book.bookId);
      if (last) meta.push(`read ${relativeTime(last)}`);
      if (meta.length) body.createDiv({ cls: 'pb-reading-meta', text: meta.join(' · ') });

      const open = () => {
        const full = this.plugin.tracker.getCachedBooks().find(b => b.fast_hash === book.bookId);
        if (full) new BookDetailModal(this.app, this.plugin, full).open();
      };
      card.addEventListener('click', e => {
        if ((e.target as HTMLElement).closest('.pb-page-editor')) return;
        open();
      });
      card.addEventListener('keydown', e => {
        if ((e.target as HTMLElement).closest('.pb-page-editor')) return;
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          open();
        }
      });
    }
  }

  private lastReadByBook(): Map<string, number> {
    const map = new Map<string, number>();
    for (const a of this.plugin.tracker.getDatabase().getAllActivities()) {
      if (a.type === 'started' && (a.newProgress ?? 0) >= 100) continue;
      const t = a.timestamp || Date.parse(a.date);
      if (t > (map.get(a.bookId) || 0)) map.set(a.bookId, t);
    }
    return map;
  }

  /** Small "320p" chip; click to type the real page count. */
  private async renderPageCountEditor(container: HTMLElement, bookId: string, title: string): Promise<void> {
    container.empty();
    const db = this.plugin.tracker.getDatabase();
    const current = await db.getBookPageCount(bookId);
    const chip = container.createEl('button', {
      cls: `pb-page-chip ${current ? 'has-pages' : ''}`,
      text: current ? `${current}p` : 'Set pages',
      attr: { 'aria-label': current ? `${current} pages - click to change` : 'Set the number of pages (makes page estimates exact)' },
    });
    chip.addEventListener('click', e => {
      e.stopPropagation();
      container.empty();
      const input = container.createEl('input', { type: 'number', cls: 'pb-page-input', attr: { placeholder: 'pages', min: '1' } });
      input.value = current ? String(current) : '';
      input.addEventListener('click', ev => ev.stopPropagation());
      input.focus();
      input.select();
      let done = false;
      const finish = async (save: boolean) => {
        if (done) return;
        done = true;
        const value = parseInt(input.value);
        if (save && value > 0 && value !== current) {
          await db.setBookPageCount(bookId, value);
          new Notice(`${title}: ${value} pages`);
          this.plugin.events.trigger('data-changed');
          return;
        }
        this.renderPageCountEditor(container, bookId, title);
      };
      input.addEventListener('blur', () => finish(true));
      input.addEventListener('keydown', ev => {
        if (ev.key === 'Enter') finish(true);
        else if (ev.key === 'Escape') finish(false);
      });
    });
  }

  // ------------------------------------------------------------------ heatmap / calendar

  private renderHeatmapSection(root: HTMLElement, analytics: ReadingAnalytics) {
    const section = root.createDiv({ cls: 'pb-section pb-activity-map' });
    this.renderHeatmapContent(section, analytics);
  }

  private renderHeatmapContent(section: HTMLElement, analytics: ReadingAnalytics) {
    section.empty();
    const head = section.createDiv({ cls: 'pb-section-head' });
    head.createEl('h3', { cls: 'pb-section-title', text: this.calendarMode ? 'Reading Calendar' : 'Reading Heatmap' });

    const toggle = head.createDiv({ cls: 'pb-segmented', attr: { role: 'tablist' } });
    const mk = (label: string, active: boolean, onClick: () => void) => {
      const b = toggle.createEl('button', { text: label, cls: active ? 'is-active' : '', attr: { role: 'tab', 'aria-selected': String(active) } });
      b.addEventListener('click', onClick);
    };
    mk('Year', !this.calendarMode, () => {
      this.calendarMode = false;
      this.renderHeatmapContent(section, analytics);
    });
    mk('Month', this.calendarMode, () => {
      this.calendarMode = true;
      this.renderHeatmapContent(section, analytics);
    });

    if (this.calendarMode) this.drawCalendar(section, analytics);
    else this.drawHeatmap(section, analytics);
  }

  private drawHeatmap(container: HTMLElement, analytics: ReadingAnalytics): void {
    const today = new Date();
    const year = today.getFullYear();
    const data = getHeatmapData(analytics.dailyPages);
    const offset = new Date(year, 0, 1).getDay(); // Sunday = 0 -> first column starts on Sunday
    const weeks = Math.ceil((offset + data.length) / 7);
    const todayStr = localDateString(today);

    const panel = container.createDiv({ cls: 'pb-heatmap' });
    const summary = panel.createDiv({ cls: 'pb-heatmap-summary' });
    summary.createSpan({ cls: 'pb-heatmap-year', text: String(year) });
    summary.createSpan({ text: `${analytics.totalPagesYear.toLocaleString()} pages · ${analytics.readingDaysYear} reading day${analytics.readingDaysYear === 1 ? '' : 's'}` });

    const scroller = panel.createDiv({ cls: 'pb-heatmap-scroll' });
    const grid = scroller.createDiv({ cls: 'pb-heatmap-grid' });
    grid.style.setProperty('--weeks', String(weeks));

    // Month labels positioned on the week column where the month starts
    const months = grid.createDiv({ cls: 'pb-heatmap-months' });
    for (let m = 0; m < 12; m++) {
      const dayIndex = Math.floor((new Date(year, m, 1).getTime() - new Date(year, 0, 1).getTime()) / 864e5);
      const col = Math.floor((offset + dayIndex) / 7);
      const label = months.createSpan({ text: MONTHS_SHORT[m] });
      label.style.gridColumn = `${col + 1}`;
    }

    const days = grid.createDiv({ cls: 'pb-heatmap-days' });
    ['', 'Mon', '', 'Wed', '', 'Fri', ''].forEach(d => days.createSpan({ text: d }));

    const cells = grid.createDiv({ cls: 'pb-heatmap-cells' });
    for (let i = 0; i < offset; i++) cells.createDiv({ cls: 'pb-heat-cell is-blank' });

    // Levels relative to the daily goal, so the colours mean something personal
    const goal = this.plugin.settings.dailyReadingGoalPages || 20;
    let todayCell: HTMLElement | null = null;
    for (const day of data) {
      const level = day.pages <= 0 ? 0 : day.pages < goal * 0.5 ? 1 : day.pages < goal ? 2 : day.pages < goal * 2 ? 3 : 4;
      const cell = cells.createDiv({ cls: `pb-heat-cell level-${level}` });
      if (day.date > todayStr) cell.addClass('is-future');
      if (day.date === todayStr) {
        cell.addClass('is-today');
        todayCell = cell;
      }
      const d = new Date(day.date + 'T12:00:00');
      cell.setAttr('aria-label', `${d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' })}: ${day.pages} page${day.pages === 1 ? '' : 's'}`);
    }

    const legend = panel.createDiv({ cls: 'pb-heatmap-legend' });
    legend.createSpan({ text: 'Less' });
    for (let l = 0; l <= 4; l++) legend.createDiv({ cls: `pb-heat-cell level-${l}` });
    legend.createSpan({ text: 'More' });

    // Show the current week when the grid is wider than the sidebar
    window.requestAnimationFrame(() => {
      if (todayCell && scroller.scrollWidth > scroller.clientWidth) {
        scroller.scrollLeft = Math.max(0, todayCell.offsetLeft - scroller.clientWidth * 0.75);
      }
    });
  }

  private drawCalendar(container: HTMLElement, analytics: ReadingAnalytics): void {
    const cal = container.createDiv({ cls: 'pb-calendar' });
    const nav = cal.createDiv({ cls: 'pb-calendar-nav' });

    const go = (delta: number) => {
      this.calendarMonth += delta;
      if (this.calendarMonth < 0) {
        this.calendarMonth = 11;
        this.calendarYear--;
      } else if (this.calendarMonth > 11) {
        this.calendarMonth = 0;
        this.calendarYear++;
      }
      this.renderHeatmapContent(container, analytics);
    };
    const prev = nav.createEl('button', { cls: 'pb-icon-btn', attr: { 'aria-label': 'Previous month' } });
    setIcon(prev, 'chevron-left');
    prev.addEventListener('click', () => go(-1));

    const data = getCalendarData(analytics.dailyBooks, analytics.dailyPages, this.calendarYear, this.calendarMonth);
    const monthPages = data.reduce((sum, d) => sum + d.totalPages, 0);
    const title = nav.createDiv({ cls: 'pb-calendar-title' });
    title.createDiv({ text: `${MONTHS_LONG[this.calendarMonth]} ${this.calendarYear}` });
    title.createDiv({ cls: 'pb-calendar-sub', text: `${monthPages.toLocaleString()} pages · ${data.filter(d => d.books.length).length} reading days` });

    const next = nav.createEl('button', { cls: 'pb-icon-btn', attr: { 'aria-label': 'Next month' } });
    setIcon(next, 'chevron-right');
    next.addEventListener('click', () => go(1));

    const now = new Date();
    if (this.calendarYear !== now.getFullYear() || this.calendarMonth !== now.getMonth()) {
      const todayBtn = nav.createEl('button', { cls: 'pb-text-btn', text: 'Today' });
      todayBtn.addEventListener('click', () => {
        this.calendarYear = now.getFullYear();
        this.calendarMonth = now.getMonth();
        this.renderHeatmapContent(container, analytics);
      });
    }

    const grid = cal.createDiv({ cls: 'pb-calendar-grid' });
    for (const d of ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']) grid.createDiv({ cls: 'pb-calendar-dow', text: d });
    const first = new Date(this.calendarYear, this.calendarMonth, 1).getDay();
    for (let i = 0; i < first; i++) grid.createDiv({ cls: 'pb-calendar-cell is-blank' });

    const todayStr = localDateString(now);
    for (const day of data) {
      const cell = grid.createDiv({ cls: 'pb-calendar-cell' });
      if (day.date === todayStr) cell.addClass('is-today');
      if (day.books.length > 0) cell.addClass('has-books');
      cell.createDiv({ cls: 'pb-calendar-date', text: String(parseInt(day.date.slice(8))) });
      if (day.books.length > 0) {
        this.renderCalendarCovers(cell.createDiv({ cls: 'pb-calendar-covers' }), day.books);
        cell.setAttr('aria-label', `${day.date} · ${day.totalPages} pages · ${day.books.map(b => b.title).join(', ')}`);
      }
    }
  }

  private renderCalendarCovers(container: HTMLElement, books: CalendarBookEntry[]): void {
    const visible = books.slice(0, 3);
    container.addClass(`count-${visible.length}`);
    visible.forEach((book, i) => {
      const wrap = container.createDiv({ cls: 'pb-calendar-cover' });
      wrap.style.zIndex = String(3 - i);
      if (book.type === 'finished') wrap.addClass('is-finished');
      this.plugin.covers.render(wrap, book.title, book.coverUrl, { placeholder: book.title.charAt(0).toUpperCase() });
    });
    if (books.length > 3) container.createDiv({ cls: 'pb-calendar-more', text: `+${books.length - 3}` });
  }

  // ------------------------------------------------------------------ reading pace

  private async renderPace(root: HTMLElement, reading: BookWithProgress[]) {
    const db = this.plugin.tracker.getDatabase();
    const settings = this.plugin.settings;
    const insights = computeInsights({
      activities: db.getAllActivities(),
      pageCounts: await db.getAllBookPageCounts(),
      defaultPages: settings.estimatedPagesPerBook || 300,
      fallbackSpeed: settings.readingSpeedPagesPerHour || 40,
      reading: reading.map(b => ({ bookId: b.bookId, title: b.title, progress: b.progress })),
      finishedThisYear: await db.getBooksFinishedInYear(new Date().getFullYear()),
    });

    const content = this.accordion(root, {
      title: 'Reading Pace',
      subtitle: insights.pagesPerDay30 > 0 ? `${insights.pagesPerDay30} pages / day (30d)` : 'not enough data yet',
      cls: 'pb-pace',
      defaultOpen: true,
    });

    if (insights.weekly.every(w => w.pages === 0)) {
      content.createDiv({ cls: 'pb-empty-inline', text: 'Your pace appears after a few days of reading and syncing.' });
      return;
    }

    // Key figures
    const figs = content.createDiv({ cls: 'pb-figure-grid' });
    const fig = (label: string, value: string, sub: string, hint?: string) => {
      const f = figs.createDiv({ cls: 'pb-figure' });
      if (hint) f.setAttr('title', hint);
      f.createDiv({ cls: 'pb-figure-label', text: label });
      f.createDiv({ cls: 'pb-figure-value', text: value });
      f.createDiv({ cls: 'pb-figure-sub', text: sub });
    };
    fig('Reading speed', `${insights.speed}`, insights.speedMeasured ? `pages / hour · measured (${insights.speedSamples} samples)` : 'pages / hour · estimate',
      insights.speedMeasured ? 'Median of pages read between syncs during the same session.' : 'Not enough timed sessions yet - uses the estimate from the settings. Frequent auto-sync makes this measurable.');
    fig('Typical session', `${insights.avgSessionPages}`, `pages · ~${insights.avgSessionMinutes} min`);
    fig('On reading days', `${insights.pagesPerReadingDay30}`, `pages · ${insights.readingDays30} days in the last 30`);
    fig('Time spent', `~${insights.hoursRead30} h`, 'reading in the last 30 days');

    // Weekly chart
    const week = content.createDiv({ cls: 'pb-chart-block' });
    week.createDiv({ cls: 'pb-chart-title', text: 'Pages per week' });
    const fmt = (iso: string) => new Date(iso + 'T12:00:00').toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
    barChart(
      week,
      insights.weekly.map((w, i) => ({
        label: i % 3 === 2 || i === insights.weekly.length - 1 ? fmt(w.start) : '',
        title: i === insights.weekly.length - 1 ? 'This week' : `Week of ${fmt(w.start)}`,
        value: w.pages,
        emphasis: i === insights.weekly.length - 1,
      })),
      { unit: 'pages', ariaLabel: 'Pages read per week over the last 12 weeks', tableHeader: ['Week', 'Pages'] }
    );

    // When you read
    const rhythm = content.createDiv({ cls: 'pb-chart-pair' });
    if (insights.hasTimedData) {
      const hours = rhythm.createDiv({ cls: 'pb-chart-block' });
      const buckets = ['0-3', '3-6', '6-9', '9-12', '12-15', '15-18', '18-21', '21-24'];
      hours.createDiv({ cls: 'pb-chart-title', text: 'Time of day' });
      barChart(
        hours,
        insights.byHour.map((v, i) => ({ label: buckets[i], title: `${buckets[i]} h`, value: v, emphasis: i === insights.bestHourBucket })),
        { height: 90, unit: 'pages', ariaLabel: 'Pages read by time of day', tableHeader: ['Hours', 'Pages'] }
      );
    }
    const days = rhythm.createDiv({ cls: 'pb-chart-block' });
    const dayNames = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
    days.createDiv({ cls: 'pb-chart-title', text: 'Day of week' });
    barChart(
      days,
      insights.byWeekday.map((v, i) => ({ label: dayNames[i], title: dayNames[i], value: v, emphasis: i === insights.bestWeekday })),
      { height: 90, unit: 'pages', ariaLabel: 'Pages read by day of week', tableHeader: ['Day', 'Pages'] }
    );

    const insightsText = this.paceSentence(insights);
    if (insightsText) content.createDiv({ cls: 'pb-pace-note', text: insightsText });

    // Finish predictions
    const preds = insights.predictions.filter(p => p.finishDate);
    if (preds.length === 0 && insights.predictions.length > 0) {
      content.createDiv({ cls: 'pb-pace-note', text: 'Finish dates appear once you have read a bit more of your current books.' });
    }
    if (preds.length > 0) {
      const block = content.createDiv({ cls: 'pb-chart-block' });
      block.createDiv({ cls: 'pb-chart-title', text: 'When you will finish' });
      const list = block.createDiv({ cls: 'pb-predictions' });
      for (const p of preds.sort((a, b) => (a.days ?? 1e9) - (b.days ?? 1e9))) {
        const row = list.createDiv({ cls: 'pb-prediction' });
        row.createDiv({ cls: 'pb-prediction-title', text: p.title });
        const track = row.createDiv({ cls: 'pb-progress' });
        track.createDiv({ cls: 'pb-progress-fill' }).style.width = `${p.progress}%`;
        const when = p.finishDate!.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: p.finishDate!.getFullYear() !== new Date().getFullYear() ? 'numeric' : undefined });
        row.createDiv({
          cls: 'pb-prediction-when',
          text: `${when} · ${p.pagesLeft} pages left`,
          attr: { title: p.basis === 'book' ? `Based on your pace in this book (${p.pagesPerDay.toFixed(1)} pages/day)` : 'Based on your overall pace' },
        });
      }
    }
    const finishedNow = await db.getBooksFinishedInYear(new Date().getFullYear());
    if (insights.projectedBooksThisYear !== null && insights.projectedBooksThisYear > finishedNow) {
      content.createDiv({ cls: 'pb-pace-note', text: `At your 30-day pace you would finish about ${insights.projectedBooksThisYear} book${insights.projectedBooksThisYear === 1 ? '' : 's'} this year (goal ${settings.yearlyGoal || 20}).` });
    }
  }

  private paceSentence(i: ReadingInsights): string {
    const parts: string[] = [];
    const bucketNames = ['after midnight', 'in the early morning', 'in the morning', 'late morning', 'early afternoon', 'in the afternoon', 'in the evening', 'late at night'];
    const dayNames = ['Mondays', 'Tuesdays', 'Wednesdays', 'Thursdays', 'Fridays', 'Saturdays', 'Sundays'];
    if (i.bestHourBucket !== null && i.hasTimedData) parts.push(`you read most ${bucketNames[i.bestHourBucket]}`);
    if (i.bestWeekday !== null) parts.push(`${dayNames[i.bestWeekday]} are your biggest reading days`);
    if (parts.length === 0) return '';
    const text = parts.join(', and ');
    return text.charAt(0).toUpperCase() + text.slice(1) + '.';
  }

  // ------------------------------------------------------------------ activity

  private async renderActivity(root: HTMLElement) {
    const db = this.plugin.tracker.getDatabase();
    const all = await db.getRecentActivities(40);
    const activities = all.filter(a => !(a.type === 'started' && (a.newProgress ?? 0) >= 100)).slice(0, 8);
    const content = this.accordion(root, {
      title: 'Recent Activity',
      subtitle: activities.length ? `latest ${relativeTime(activities[0].timestamp || activities[0].date)}` : 'No activity yet',
    });
    if (activities.length === 0) {
      content.createDiv({ cls: 'pb-empty-inline', text: 'No reading activity recorded yet. Read a little and sync!' });
      return;
    }
    const pageCounts = await db.getAllBookPageCounts();
    const fallbackPages = this.plugin.settings.estimatedPagesPerBook || 300;
    const list = content.createEl('ul', { cls: 'pb-activity-list' });
    for (const a of activities) {
      const li = list.createEl('li', { cls: `pb-activity is-${a.type}` });
      setIcon(li.createDiv({ cls: 'pb-activity-icon' }), a.type === 'finished' ? 'trophy' : a.type === 'started' ? 'book-open' : 'bookmark');
      const text = li.createDiv({ cls: 'pb-activity-text' });
      text.createDiv({ cls: 'pb-activity-title', text: a.title });
      text.createDiv({ cls: 'pb-activity-desc', text: this.describeActivity(a, pageCounts[a.bookId] || fallbackPages) });
      li.createDiv({ cls: 'pb-activity-when', text: relativeTime(a.timestamp || a.date) });
    }
  }

  private describeActivity(a: ReadingActivity, pageCount: number): string {
    switch (a.type) {
      case 'finished':
        return 'Finished 🎉';
      case 'started':
        return `Started · at ${Math.round(a.newProgress ?? 0)}%`;
      default: {
        const pages = Math.round(((a.progressDelta || 0) / 100) * pageCount);
        return `Read ~${pages} page${pages === 1 ? '' : 's'} · now ${Math.round(a.newProgress ?? 0)}%`;
      }
    }
  }

  // ------------------------------------------------------------------ statistics

  private renderReadingStats(root: HTMLElement, analytics: ReadingAnalytics) {
    const content = this.accordion(root, { title: 'Reading Statistics', subtitle: `${analytics.totalPages30Days.toLocaleString()} pages in 30 days` });
    const grid = content.createDiv({ cls: 'pb-figure-grid' });
    const fig = (label: string, value: string, sub?: string, cls?: string) => {
      const f = grid.createDiv({ cls: `pb-figure ${cls ?? ''}` });
      f.createDiv({ cls: 'pb-figure-label', text: label });
      f.createDiv({ cls: 'pb-figure-value', text: value });
      if (sub) f.createDiv({ cls: 'pb-figure-sub', text: sub });
    };
    fig('Last 30 days', `${analytics.totalPages30Days.toLocaleString()}`, 'pages');
    fig('Daily average', `${Math.round(analytics.totalPages30Days / 30)}`, 'pages / day (30d)');
    const t = analytics.trendPercent;
    fig('Trend', `${t >= 0 ? '↗' : '↘'} ${Math.abs(t).toFixed(0)}%`, 'vs previous 30 days', t >= 0 ? 'is-up' : 'is-down');
    fig(
      'Best day',
      `${analytics.bestDayPages}`,
      analytics.bestDayDate ? new Date(analytics.bestDayDate + 'T12:00:00').toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }) : 'pages'
    );
    fig('This month', `${analytics.totalPagesMonth.toLocaleString()}`, `${analytics.readingDaysMonth} of ${analytics.possibleDaysMonth} days`);
    fig('Longest streak', `${analytics.longestStreak}`, analytics.longestStreak === 1 ? 'day' : 'days');
  }

  // ------------------------------------------------------------------ spark of memory

  private async renderSparkOfMemory(root: HTMLElement) {
    const highlight = await this.plugin.tracker.getRandomHighlight();
    if (!highlight) return;
    const preview = highlight.text.length > 60 ? highlight.text.substring(0, 60).trim() + '…' : highlight.text;
    const content = this.accordion(root, { title: 'Spark of Memory', subtitle: `“${preview}”`, cls: 'pb-spark' });
    this.fillSpark(content, highlight);
  }

  private fillSpark(content: HTMLElement, highlight: { text: string; title: string; path: string }) {
    content.empty();
    const card = content.createDiv({ cls: 'pb-spark-card' });
    card.createEl('blockquote', { cls: 'pb-spark-quote', text: highlight.text });
    const foot = card.createDiv({ cls: 'pb-spark-foot' });
    const link = foot.createEl('a', { cls: 'pb-spark-source', text: `— ${highlight.title}`, href: '#' });
    link.addEventListener('click', e => {
      e.preventDefault();
      this.app.workspace.openLinkText(highlight.path, '', true);
    });
    const hub = foot.createEl('button', { cls: 'pb-text-btn pb-spark-hub', text: 'All highlights' });
    hub.addEventListener('click', () => this.plugin.activateHighlightsView());
    const another = foot.createEl('button', { cls: 'pb-icon-btn', attr: { 'aria-label': 'Show another highlight' } });
    setIcon(another, 'shuffle');
    another.addEventListener('click', async () => {
      const next = await this.plugin.tracker.getRandomHighlight();
      if (next) this.fillSpark(content, next);
    });
  }

  // ------------------------------------------------------------------ helpers

  /** Collapsible section; remembers open/closed per section. */
  private accordion(container: HTMLElement, opts: { title: string; subtitle?: string; cls?: string; defaultOpen?: boolean }): HTMLElement {
    const key = `pocketbook-dashboard-open:${opts.title}`;
    const details = container.createEl('details', { cls: `pb-section pb-accordion ${opts.cls ?? ''}` });
    const saved = window.localStorage.getItem(key);
    if (saved === '1' || (saved === null && opts.defaultOpen)) details.setAttribute('open', '');
    details.addEventListener('toggle', () => window.localStorage.setItem(key, details.open ? '1' : '0'));
    const summary = details.createEl('summary');
    summary.createEl('h3', { cls: 'pb-section-title', text: opts.title });
    if (opts.subtitle) summary.createSpan({ cls: 'pb-accordion-sub', text: opts.subtitle });
    return details.createDiv({ cls: 'pb-accordion-body' });
  }
}
