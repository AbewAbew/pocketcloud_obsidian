import { App, Notice, TFile, normalizePath, parseYaml } from 'obsidian';
import { PocketbookCloudApiClient, PocketbookCloudBook, PocketbookCloudLoginClient, PocketbookCloudNote } from './apiclient';
import { TemplatingService } from './templating';
import PocketbookCloudHighlightsImporterPlugin from './main';
import { PocketbookCloudHighlightsImporterPluginSettings } from './settings';
import { OpenLibraryClient } from './openlibrary';
import { mapLimit } from './utils/concurrency';
import { bookProgress, sanitizeFileName } from './utils/books';

const CFI = require('epub-cfi-resolver');

export interface SyncOptions {
  /** Background (auto) sync: no progress popups, only a summary if something new arrived. */
  silent?: boolean;
}

export interface SyncResult {
  books: number;
  notesCreated: number;
  notesUpdated: number;
  newHighlights: number;
  failed: { title: string; error: string }[];
  durationMs: number;
}

interface EnrichmentData {
  rating: number | null;
  subjects: string[];
  description: string;
  pages: number | null;
  fetchedAt: string;
}

const BOOK_CONCURRENCY = 3;
const HIGHLIGHT_CONCURRENCY = 6;

export class PocketbookCloudHighlightsImporter {
  ol_client: OpenLibraryClient;
  templating_service: TemplatingService;

  private running: Promise<SyncResult> | null = null;
  private enrichmentCache: Record<string, EnrichmentData> | null = null;
  private _api: { login: PocketbookCloudLoginClient; api: PocketbookCloudApiClient } | null = null;

  constructor(private app: App, private plugin: PocketbookCloudHighlightsImporterPlugin, private settings: PocketbookCloudHighlightsImporterPluginSettings) {
    this.ol_client = new OpenLibraryClient();
    this.templating_service = new TemplatingService();
  }

  /** API client, always built from the current settings (login may have changed them). */
  get api_client(): PocketbookCloudApiClient {
    const s = this.plugin.settings;
    // Rebuild when the account or login changes (log in / log out / token renewal)
    const signature = `${s.username}|${s.refresh_token}|${s.access_token ? 'token' : 'none'}`;
    if (!this._api || (this._api as any).signature !== signature) {
      const login = new PocketbookCloudLoginClient(
        this.plugin,
        s.username,
        null,
        s.shop_name,
        s.access_token,
        s.refresh_token,
        new Date(s.access_token_valid_until)
      );
      this._api = { login, api: new PocketbookCloudApiClient(login) };
      (this._api as any).signature = signature;
    }
    return this._api.api;
  }

  get isRunning(): boolean {
    return this.running !== null;
  }

  /**
   * Sync the library: record reading progress and import new highlights.
   * Concurrent calls share the same run.
   */
  async importHighlights(options: SyncOptions = {}): Promise<SyncResult> {
    if (this.running) {
      if (!options.silent) new Notice('A sync is already running…');
      return this.running;
    }
    this.running = this.runSync(options).finally(() => {
      this.running = null;
    });
    return this.running;
  }

  private async runSync({ silent = false }: SyncOptions): Promise<SyncResult> {
    const started = Date.now();
    const settings = this.plugin.settings;
    const result: SyncResult = { books: 0, notesCreated: 0, notesUpdated: 0, newHighlights: 0, failed: [], durationMs: 0 };

    const notice = silent ? null : new Notice('📚 Connecting to Pocketbook Cloud…', 0);
    const setStatus = (text: string) => {
      notice?.setMessage(text);
      this.plugin.events.trigger('sync-progress', text);
    };
    this.plugin.events.trigger('sync-start');

    try {
      const books = await this.api_client.getBooks();
      result.books = books.length;

      // Reading progress / tracker (also keeps the dashboard's book list fresh)
      try {
        if (settings.enableTracking) await this.plugin.tracker.onSync(books);
        else await this.plugin.tracker.setLibrary(books);
      } catch (e) {
        console.error('[Pocketbook] Tracker sync failed:', e);
      }

      let done = 0;
      setStatus(`📚 Syncing ${books.length} books…`);
      await mapLimit(
        books,
        BOOK_CONCURRENCY,
        async book => {
          const outcome = await this.syncBook(book);
          result.newHighlights += outcome.newHighlights;
          if (outcome.created) result.notesCreated++;
          else if (outcome.updated) result.notesUpdated++;
          done++;
          setStatus(`📚 Syncing ${done}/${books.length} · ${book.title}`);
        },
        (book, error) => {
          done++;
          const message = error instanceof Error ? error.message : String(error);
          console.error(`[Pocketbook] Failed to sync "${book.title}":`, error);
          result.failed.push({ title: book.title, error: message });
        }
      );

      await this.saveEnrichmentCache();

      try {
        this.plugin.goodreads?.prune(books);
        await this.plugin.saveCache();
      } catch (e) {
        console.warn('[Pocketbook] Pruning failed:', e);
      }
      await this.plugin.updateStatusBar();
    } catch (e) {
      notice?.hide();
      const message = e instanceof Error ? e.message : String(e);
      new Notice(`❌ Sync failed: ${message}`, 10000);
      this.plugin.events.trigger('sync-end', null);
      throw e;
    }

    result.durationMs = Date.now() - started;
    this.plugin.settings.lastSyncResult = {
      at: new Date().toISOString(),
      books: result.books,
      newHighlights: result.newHighlights,
      failed: result.failed.length,
    };
    await this.plugin.saveData(this.plugin.settings);

    const summary = this.summarize(result);
    if (notice) {
      notice.setMessage(summary);
      window.setTimeout(() => notice.hide(), 6000);
    } else if (result.newHighlights > 0 || result.notesCreated > 0) {
      new Notice(summary, 6000);
    }
    this.plugin.events.trigger('sync-end', result);
    return result;
  }

  private summarize(r: SyncResult): string {
    const parts = [`✅ Synced ${r.books} book${r.books === 1 ? '' : 's'}`];
    if (r.newHighlights > 0) parts.push(`${r.newHighlights} new highlight${r.newHighlights === 1 ? '' : 's'}`);
    if (r.notesCreated > 0) parts.push(`${r.notesCreated} new note${r.notesCreated === 1 ? '' : 's'}`);
    if (r.newHighlights === 0 && r.notesCreated === 0) parts.push('no new highlights');
    let text = parts.join(' · ');
    if (r.failed.length > 0) {
      text += `\n⚠️ ${r.failed.length} failed: ${r.failed.slice(0, 3).map(f => f.title).join(', ')}${r.failed.length > 3 ? '…' : ''} (see console)`;
    }
    return text;
  }

  /**
   * Import highlights of one book. Only highlights that are not yet in the note are downloaded.
   */
  private async syncBook(book: PocketbookCloudBook): Promise<{ created: boolean; updated: boolean; newHighlights: number }> {
    const none = { created: false, updated: false, newHighlights: 0 };
    const highlightIds = await this.api_client.getHighlightIdsForBook(book.fast_hash);

    const baseContext = this.buildContext(book, null, null);
    const filePath = await this.resolveNotePath(baseContext);
    const existingFile = this.app.vault.getAbstractFileByPath(filePath);
    const file = existingFile instanceof TFile ? existingFile : null;

    if (!file && highlightIds.length === 0) return none;

    const existingContent = file ? await this.app.vault.read(file) : '';
    const existingIds = new Set<string>();
    for (const m of existingContent.matchAll(/%%begin-highlight-(.+?)%%/g)) existingIds.add(m[1]);

    const newIds = highlightIds.filter(h => !existingIds.has(h.uuid));
    const fetched = await mapLimit(newIds, HIGHLIGHT_CONCURRENCY, h => this.api_client.getHighlight(h.uuid, book.fast_hash));
    const highlights = fetched.filter(
      (h): h is PocketbookCloudNote =>
        !!h && ((h.quotation?.text?.trim().length ?? 0) > 0 || (h.note?.text?.trim().length ?? 0) > 0)
    );

    if (!file && highlights.length === 0) return none;

    // Metadata enrichment (cached - Open Library is only asked once per book)
    const coverPath = await this.ensureCover(book);
    const enrichment = await this.getEnrichment(book);
    const context = this.buildContext(book, enrichment, coverPath);

    const pageTemplate = this.settings.page_template.trim().length > 0 ? this.settings.page_template : TemplatingService.getDefaultPageTemplate();
    const renderedHighlights = await this.renderHighlights(book, highlights);

    if (!file) {
      const folder = normalizePath(this.settings.import_folder || '/');
      if (folder !== '/' && !this.app.vault.getAbstractFileByPath(folder)) await this.app.vault.createFolder(folder);
      let content = await this.templating_service.render(pageTemplate, context);
      if (!content.endsWith('\n')) content += '\n';
      content += renderedHighlights.map(h => h + '\n\n---\n\n').join('');
      await this.app.vault.create(filePath, content);
      return { created: true, updated: false, newHighlights: highlights.length };
    }

    // Existing note: refresh frontmatter values without dropping properties the user added.
    const freshRendered = await this.templating_service.render(pageTemplate, context);
    const fmBlock = (text: string) => (text.match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1] ?? '').replace(/[ \t]+$/gm, '').trim();
    const unchanged = fmBlock(freshRendered) === fmBlock(existingContent);
    const freshFm = unchanged ? null : this.parseFrontmatter(freshRendered);
    let changed = false;
    if (freshFm) {
      // Lists (tags, aliases, ...) are merged: keep what the note already has (incl. your own tags), add new items.
      const merge = (existing: unknown, fresh: unknown): unknown => {
        if (Array.isArray(existing) && Array.isArray(fresh)) {
          const seen = new Set(existing.map(v => JSON.stringify(v)));
          return [...existing, ...fresh.filter(v => !seen.has(JSON.stringify(v)))];
        }
        return fresh;
      };
      const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
      const current: Record<string, unknown> = this.app.metadataCache.getFileCache(file)?.frontmatter ?? {};
      const differs = Object.entries(freshFm).some(([k, v]) => !same(current[k], merge(current[k], v)));
      if (differs) {
        await this.app.fileManager.processFrontMatter(file, fm => {
          for (const [key, value] of Object.entries(freshFm)) {
            const next = merge(fm[key], value);
            if (!same(fm[key], next)) fm[key] = next;
          }
        });
        changed = true;
      }
    }

    if (renderedHighlights.length > 0) {
      await this.app.vault.process(file, data => {
        const base = data.endsWith('\n') ? data : data + '\n';
        return base + renderedHighlights.map(h => h + '\n\n---\n\n').join('');
      });
      changed = true;
    }

    return { created: false, updated: changed, newHighlights: highlights.length };
  }

  private parseFrontmatter(rendered: string): Record<string, unknown> | null {
    const m = rendered.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    if (!m) return null;
    try {
      const parsed = parseYaml(m[1]);
      if (!parsed || typeof parsed !== 'object') return null;
      // Keep date-like scalars exactly as the template wrote them (YAML parsers may turn them into Date objects)
      for (const [key, value] of Object.entries(parsed)) {
        if (value instanceof Date) {
          const raw = new RegExp(`^${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}:[ \t]*(.*)$`, 'm').exec(m[1])?.[1]?.trim() ?? '';
          parsed[key] = raw.replace(/^["']|["']$/g, '');
        }
      }
      return parsed;
    } catch (e) {
      console.warn('[Pocketbook] Could not parse rendered frontmatter:', e);
      return null;
    }
  }

  private async resolveNotePath(context: Record<string, unknown>): Promise<string> {
    let filenameTemplate = this.settings.filename_template;
    if (!filenameTemplate || filenameTemplate.trim().length === 0) filenameTemplate = '{{ title }}';
    let name = sanitizeFileName(await this.templating_service.render(filenameTemplate, context));
    if (name.length === 0) name = 'Untitled Book';
    const folder = normalizePath(this.settings.import_folder || '/');
    return normalizePath(folder === '/' ? `${name}.md` : `${folder}/${name}.md`);
  }

  /** Path of the note for a book (if it exists). Used by the book detail view. */
  async findNoteForBook(book: PocketbookCloudBook): Promise<TFile | null> {
    const path = await this.resolveNotePath(this.buildContext(book, null, null));
    const f = this.app.vault.getAbstractFileByPath(path);
    return f instanceof TFile ? f : null;
  }

  private async ensureCover(book: PocketbookCloudBook): Promise<string> {
    const remote = book.metadata?.cover?.[0]?.path;
    if (!this.settings.covers_folder) return remote || '';
    const file = await this.plugin.covers.ensure(book.title, remote);
    return file ? file.path : remote || '';
  }

  private buildContext(book: PocketbookCloudBook, enrichment: EnrichmentData | null, coverPath: string | null): Record<string, any> {
    const meta: any = book.metadata || {};
    let calibreId = '';
    let hardcoverId = '';
    let hardcoverSlug = '';
    let bookUuid = '';
    if (Array.isArray(meta.book_id)) {
      for (const idStr of meta.book_id) {
        if (typeof idStr !== 'string') continue;
        if (idStr.startsWith('calibre:')) calibreId = idStr.replace('calibre:', '');
        else if (idStr.startsWith('hardcover-id:')) hardcoverId = idStr.replace('hardcover-id:', '');
        else if (idStr.startsWith('hardcover-slug:')) hardcoverSlug = idStr.replace('hardcover-slug:', '');
        else if (idStr.startsWith('uuid:')) bookUuid = idStr.replace('uuid:', '');
      }
    }

    // The API has returned collections both as a comma-separated string and as an array.
    const rawCollections: unknown = book.collections;
    const collectionList: unknown[] = Array.isArray(rawCollections)
      ? rawCollections
      : typeof rawCollections === 'string'
        ? rawCollections.split(',')
        : [];
    const collectionTags = collectionList
      .map((c: any) => (typeof c === 'string' ? c : c?.name ?? c?.title ?? ''))
      .map((t: string) => String(t).trim())
      .filter((t: string) => t.length > 0);

    const sanitizeTag = (tag: string) => tag.trim().replace(/\s+/g, '-').replace(/[^\w\-]/g, '');
    const allTags = [...new Set([...collectionTags, ...(enrichment?.subjects ?? [])])].map(sanitizeTag).filter(t => t.length > 0);

    const description = this.cleanDescription(
      meta.description || meta.annotation || meta.summary || (book as any).description || (book as any).annotation || enrichment?.description || ''
    );
    const cover = coverPath ?? meta.cover?.[0]?.path ?? '';

    return {
      title: book.title,
      authors: Array.isArray(meta.authors) ? meta.authors : [meta.authors].filter(Boolean),
      isbn: meta.isbn,
      year: meta.year,
      publisher: meta.publisher,
      id: book.id,
      fast_hash: book.fast_hash,
      calibre_id: calibreId,
      hardcover_id: hardcoverId,
      hardcover_slug: hardcoverSlug,
      book_uuid: bookUuid,
      tags: allTags,
      description,
      rating: enrichment?.rating ?? null,
      pages: enrichment?.pages ?? null,
      read_url: `https://cloud.pocketbook.digital/reader_new/?${book.fast_hash}`,
      cover_url: String(cover).replace(/["']/g, '').replace(/ /g, '%20'), // Encode spaces for standard markdown links
      uploaded_at: this.formatDate(book.created_at),
      progress: bookProgress(book),
      status: book.read_status,
    };
  }

  private async renderHighlights(book: PocketbookCloudBook, highlights: PocketbookCloudNote[]): Promise<string[]> {
    try {
      if (this.settings.sort_by === 'date') {
        highlights.sort((a, b) => new Date(a.mark?.created || 0).getTime() - new Date(b.mark?.created || 0).getTime());
      } else {
        highlights.sort((a, b) => CFI.compare(this.cfi(a.quotation.begin), this.cfi(b.quotation.begin)));
      }
    } catch (e) {
      highlights.sort((a, b) => +a.quotation?.updated - +b.quotation?.updated);
    }

    const template = this.settings.highlight_template.trim().length > 0 ? this.settings.highlight_template : TemplatingService.getDefaultHighlightTemplate();
    const moment = (globalThis as any).moment;
    const out: string[] = [];
    for (const h of highlights) {
      const created = Number(h.mark?.created) * 1000;
      out.push(
        await this.templating_service.render(template, {
          uuid: h.uuid,
          quote: h.quotation?.text ?? '',
          note: h.note?.text ?? '',
          color: h.color?.value,
          created_at: Number.isFinite(created)
            ? moment
              ? moment(created).utc().format('YYYY-MM-DD HH:mm:ss [UTC]')
              : new Date(created).toISOString()
            : '',
          view_url: `https://cloud.pocketbook.digital/reader_new/?${book.fast_hash}`,
        })
      );
    }
    return out;
  }

  // ---------- Open Library enrichment (cached on disk) ----------

  private get enrichmentPath(): string {
    return normalizePath(`${this.settings.cacheFolder || 'PocketbookCache'}/openlibrary-index.json`);
  }

  private async loadEnrichmentCache(): Promise<Record<string, EnrichmentData>> {
    if (this.enrichmentCache) return this.enrichmentCache;
    this.enrichmentCache = {};
    try {
      if (await this.app.vault.adapter.exists(this.enrichmentPath)) {
        this.enrichmentCache = JSON.parse(await this.app.vault.adapter.read(this.enrichmentPath)) || {};
      }
    } catch (e) {
      console.warn('[Pocketbook] Could not read Open Library cache:', e);
    }
    return this.enrichmentCache!;
  }

  private enrichmentDirty = false;

  private async saveEnrichmentCache(): Promise<void> {
    if (!this.enrichmentDirty || !this.enrichmentCache) return;
    try {
      const folder = normalizePath(this.settings.cacheFolder || 'PocketbookCache');
      if (!(await this.app.vault.adapter.exists(folder))) await this.app.vault.createFolder(folder);
      await this.app.vault.adapter.write(this.enrichmentPath, JSON.stringify(this.enrichmentCache, null, 1));
      this.enrichmentDirty = false;
    } catch (e) {
      console.warn('[Pocketbook] Could not save Open Library cache:', e);
    }
  }

  private async getEnrichment(book: PocketbookCloudBook): Promise<EnrichmentData | null> {
    const cache = await this.loadEnrichmentCache();
    const cached = cache[book.fast_hash];
    // re-check books that found nothing after a week
    if (cached && (cached.subjects.length > 0 || cached.rating || Date.now() - Date.parse(cached.fetchedAt) < 7 * 864e5)) {
      return cached;
    }

    const data: EnrichmentData = { rating: null, subjects: [], description: '', pages: null, fetchedAt: new Date().toISOString() };
    try {
      const authors: unknown = book.metadata?.authors;
      let authorSearch = Array.isArray(authors) ? authors[0] || '' : (authors as string) || '';
      if (authorSearch.includes(',')) {
        const parts = authorSearch.split(',');
        if (parts.length === 2) authorSearch = `${parts[1].trim()} ${parts[0].trim()}`;
      }
      if (book.title && authorSearch) {
        const olBook = await this.ol_client.searchBook(book.title, authorSearch);
        if (olBook) {
          if (olBook.ratings_average) data.rating = olBook.ratings_average;
          if (Array.isArray(olBook.subject)) data.subjects = olBook.subject.slice(0, 5);
          if (olBook.number_of_pages_median) data.pages = olBook.number_of_pages_median;
          if (data.subjects.length === 0 || !data.description) {
            const olWork = await this.ol_client.getWorkDetails(olBook.key);
            if (olWork) {
              if (olWork.description) data.description = typeof olWork.description === 'string' ? olWork.description : olWork.description.value;
              if (Array.isArray(olWork.subjects) && data.subjects.length === 0) data.subjects = olWork.subjects.slice(0, 5);
            }
          }
        }
      }
    } catch (e) {
      console.warn('[Pocketbook] Open Library enrichment failed for', book.title, e);
      return cached ?? null;
    }

    // Use Open Library's page count for tracking if the user has not set one
    if (data.pages && this.settings.enableTracking) {
      const db = this.plugin.tracker.getDatabase();
      if (!(await db.getBookPageCount(book.fast_hash))) await db.setBookPageCount(book.fast_hash, data.pages);
    }

    cache[book.fast_hash] = data;
    this.enrichmentDirty = true;
    return data;
  }

  // ---------- helpers ----------

  private cfi(cfi: string) {
    return new CFI(cfi.substring(cfi.indexOf('epubcfi')));
  }

  private cleanDescription(desc: string): string {
    if (!desc) return '';
    let cleaned = desc.replace(/\(\[source\]\[\d+\]\)/gi, '').replace(/\[\d+\]:\s*https?:\/\/\S+/gi, '');
    cleaned = cleaned.replace(/----------\s*Contains:[\s\S]*?$/i, '').replace(/Contains:\s*$/im, '');
    return cleaned.trim();
  }

  private formatDate(timestamp: any): string {
    if (!timestamp) return '';
    let dateObj: Date;
    if (typeof timestamp === 'number') {
      dateObj = new Date(timestamp < 9466848000000 ? timestamp * 1000 : timestamp);
    } else {
      dateObj = new Date(timestamp);
    }
    if (isNaN(dateObj.getTime())) return '';
    const moment = (globalThis as any).moment;
    return moment ? moment(dateObj).format('YYYY-MM-DD HH:mm:ss') : dateObj.toISOString();
  }
}
