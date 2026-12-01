import { App, TFile, normalizePath } from 'obsidian';
import type PocketbookCloudHighlightsImporterPlugin from '../main';
import { addDays, localDateString } from '../utils/dates';

export interface HighlightItem {
    uuid: string;
    quote: string;
    note: string;
    color: string; // normalised colour name ('' if unknown)
    created: number | null; // ms
    bookTitle: string;
    author: string;
    path: string;
    line: number; // line of the %%begin-highlight%% marker
}

interface ReviewEntry {
    box: number; // Leitner box 1..5
    due: string; // YYYY-MM-DD
    last: string;
    seen: number;
}

interface ReviewData {
    version: 1;
    items: Record<string, ReviewEntry>;
    days: Record<string, { set: string[]; done: string[] }>;
}

/** Leitner intervals in days for boxes 1..5 */
const INTERVALS = [1, 3, 7, 16, 35];

/**
 * Index of every imported highlight (parsed from the book notes, so edits in the notes are respected)
 * plus a small spaced-repetition store for the daily review.
 */
export class HighlightIndex {
    private items: HighlightItem[] = [];
    private built = false;
    private review: ReviewData | null = null;

    constructor(private app: App, private plugin: PocketbookCloudHighlightsImporterPlugin) {}

    private get folderPrefix(): string {
        const folder = normalizePath(this.plugin.settings.import_folder || '/');
        return folder === '/' ? '' : folder + '/';
    }

    isHighlightNote(file: TFile): boolean {
        return file.extension === 'md' && (!this.folderPrefix || file.path.startsWith(this.folderPrefix));
    }

    invalidate() {
        this.built = false;
    }

    async getAll(): Promise<HighlightItem[]> {
        if (!this.built) await this.build();
        return this.items;
    }

    private async build() {
        const files = this.app.vault.getMarkdownFiles().filter(f => this.isHighlightNote(f));
        const all: HighlightItem[] = [];
        for (const file of files) {
            const content = await this.app.vault.cachedRead(file);
            if (!content.includes('%%begin-highlight-')) continue;
            const fm = this.app.metadataCache.getFileCache(file)?.frontmatter;
            const bookTitle = (fm?.title as string) || file.basename;
            const rawAuthors = fm?.authors;
            const author = Array.isArray(rawAuthors) ? String(rawAuthors[0] ?? '') : String(rawAuthors ?? '');
            all.push(...parseHighlights(content, { bookTitle, author: tidyAuthor(author), path: file.path }));
        }
        this.items = all.sort((a, b) => (b.created ?? 0) - (a.created ?? 0));
        this.built = true;
    }

    // ---------------------------------------------------------------- daily review

    private get reviewPath(): string {
        return normalizePath(`${this.plugin.settings.cacheFolder || 'PocketbookCache'}/highlight-review.json`);
    }

    private async loadReview(): Promise<ReviewData> {
        if (this.review) return this.review;
        try {
            if (await this.app.vault.adapter.exists(this.reviewPath)) {
                this.review = JSON.parse(await this.app.vault.adapter.read(this.reviewPath));
            }
        } catch (e) {
            console.warn('[Highlights] Could not read review data:', e);
        }
        if (!this.review || this.review.version !== 1) this.review = { version: 1, items: {}, days: {} };
        return this.review;
    }

    private async saveReview() {
        if (!this.review) return;
        const folder = normalizePath(this.plugin.settings.cacheFolder || 'PocketbookCache');
        if (!(await this.app.vault.adapter.exists(folder))) await this.app.vault.createFolder(folder);
        // keep only the last 60 days of daily sets
        const cutoff = addDays(localDateString(), -60);
        for (const day of Object.keys(this.review.days)) if (day < cutoff) delete this.review.days[day];
        await this.app.vault.adapter.write(this.reviewPath, JSON.stringify(this.review));
    }

    /**
     * Today's review set: highlights that are due first (spaced repetition), then ones never reviewed.
     * The set is fixed for the day, so reopening the hub shows the same cards.
     */
    async getDailyReview(): Promise<{ items: HighlightItem[]; done: Set<string> }> {
        const review = await this.loadReview();
        const all = await this.getAll();
        const byId = new Map(all.map(h => [h.uuid, h]));
        const today = localDateString();
        let day = review.days[today];
        if (!day || day.set.some(id => !byId.has(id))) {
            const count = Math.max(1, this.plugin.settings.dailyReviewCount || 5);
            const due = all
                .filter(h => review.items[h.uuid] && review.items[h.uuid].due <= today)
                .sort((a, b) => review.items[a.uuid].due.localeCompare(review.items[b.uuid].due));
            const fresh = all.filter(h => !review.items[h.uuid]).sort(() => Math.random() - 0.5);
            const set = [...due, ...fresh].slice(0, count).map(h => h.uuid);
            day = { set, done: day?.done.filter(id => set.includes(id)) ?? [] };
            review.days[today] = day;
            await this.saveReview();
        }
        return { items: day.set.map(id => byId.get(id)!).filter(Boolean), done: new Set(day.done) };
    }

    /** Record an answer: remembered moves it to a longer interval, "again" back to box 1. */
    async answer(uuid: string, remembered: boolean): Promise<void> {
        const review = await this.loadReview();
        const today = localDateString();
        const entry = review.items[uuid] ?? { box: 0, due: today, last: '', seen: 0 };
        entry.box = remembered ? Math.min(5, entry.box + 1) : 1;
        entry.due = addDays(today, INTERVALS[entry.box - 1]);
        entry.last = today;
        entry.seen++;
        review.items[uuid] = entry;
        const day = (review.days[today] ??= { set: [uuid], done: [] });
        if (!day.done.includes(uuid)) day.done.push(uuid);
        await this.saveReview();
    }

    async reviewStats(): Promise<{ learned: number; reviewed: number }> {
        const review = await this.loadReview();
        const entries = Object.values(review.items);
        return { learned: entries.filter(e => e.box >= 4).length, reviewed: entries.length };
    }
}

// --------------------------------------------------------------------- parsing

const COLOR_WORDS = ['yellow', 'red', 'green', 'blue', 'orange', 'purple', 'pink', 'gray', 'grey', 'cyan', 'violet', 'brown', 'black'];

export function parseHighlights(content: string, base: { bookTitle: string; author: string; path: string }): HighlightItem[] {
    const out: HighlightItem[] = [];
    const re = /%%begin-highlight-([^%]+)%%([\s\S]*?)%%end-highlight-\1%%/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(content)) !== null) {
        const body = m[2];
        const quote = callout(body, 'quote') ?? plainQuote(body);
        const note = callout(body, 'note') ?? '';
        if (!quote && !note) continue;
        out.push({
            uuid: m[1],
            quote,
            note,
            color: findColor(body),
            created: findDate(body),
            bookTitle: base.bookTitle,
            author: base.author,
            path: base.path,
            line: content.slice(0, m.index).split('\n').length - 1,
        });
    }
    return out;
}

function callout(body: string, type: string): string | null {
    const m = new RegExp(`^> ?\\[!${type}\\][^\\n]*\\n((?:>.*(?:\\n|$))+)`, 'mi').exec(body);
    if (!m) return null;
    return m[1].replace(/^> ?/gm, '').trim();
}

function plainQuote(body: string): string {
    return body
        .split('\n')
        .filter(l => /^>/.test(l) && !/^> ?\[!/.test(l))
        .map(l => l.replace(/^> ?/, ''))
        .join('\n')
        .trim();
}

function findColor(body: string): string {
    const m = /\*\*Colou?r\*\*:\s*([#\w]+)/i.exec(body) || /color:\s*([#\w]+)\s*;/i.exec(body);
    const value = (m?.[1] || '').toLowerCase();
    if (COLOR_WORDS.includes(value)) return value === 'grey' ? 'gray' : value;
    return value.startsWith('#') ? value : value;
}

function findDate(body: string): number | null {
    const m = /\*\*Date Created\*\*:\s*([0-9]{4}-[0-9]{2}-[0-9]{2}[ T][0-9:]{5,8})\s*(UTC)?/i.exec(body);
    if (!m) return null;
    const iso = m[1].replace(' ', 'T') + (m[2] ? 'Z' : '');
    const t = Date.parse(iso);
    return isNaN(t) ? null : t;
}

/** "King,Stephen" / "Stephen, King" -> "Stephen King" */
export function tidyAuthor(author: string): string {
    const a = author.trim();
    const calibre = /^([^,\s]+),([^,\s].*)$/.exec(a);
    if (calibre) return `${calibre[2].trim()} ${calibre[1]}`;
    return a.replace(/\s*,\s*/g, ' ').replace(/\s+/g, ' ');
}
