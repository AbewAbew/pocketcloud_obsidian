import { ItemView, Notice, TFile, WorkspaceLeaf, setIcon } from 'obsidian';
import type PocketbookCloudHighlightsImporterPlugin from '../main';
import { HighlightItem } from '../services/HighlightIndex';
import { createQuoteCard } from '../services/QuoteCard';
import { debounce } from '../utils/concurrency';
import { relativeTime } from '../utils/dates';

export const HIGHLIGHTS_VIEW_TYPE = 'pocketbook-highlights-hub';

const SWATCH: Record<string, string> = {
    yellow: '#e9c440',
    red: '#d9534f',
    green: '#5cb85c',
    blue: '#4a90d9',
    orange: '#f0883e',
    purple: '#9b6bd3',
    violet: '#9b6bd3',
    pink: '#e87fb0',
    gray: '#9a9a9a',
    cyan: '#3fb6c4',
    brown: '#a0703c',
    black: '#444',
};

type Sort = 'newest' | 'oldest' | 'book' | 'longest';

/**
 * Highlights hub: every highlight from every book, searchable, with a daily spaced-repetition review.
 */
export class HighlightsView extends ItemView {
    private all: HighlightItem[] = [];
    private query = '';
    private book = '';
    private colors = new Set<string>();
    private notesOnly = false;
    private sort: Sort = 'newest';
    private shown = 60;
    private listEl: HTMLElement | null = null;
    private countEl: HTMLElement | null = null;

    constructor(leaf: WorkspaceLeaf, private plugin: PocketbookCloudHighlightsImporterPlugin) {
        super(leaf);
    }

    getViewType() {
        return HIGHLIGHTS_VIEW_TYPE;
    }

    getDisplayText() {
        return 'Highlights';
    }

    getIcon() {
        return 'highlighter';
    }

    async onOpen() {
        this.contentEl.addClass('reading-dashboard', 'pb-dashboard', 'pb-hub');
        const reindex = debounce(async () => {
            this.plugin.highlights.invalidate();
            await this.loadHighlights();
            this.renderList();
        }, 800);
        this.registerEvent(
            this.app.vault.on('modify', f => {
                if (f instanceof TFile && this.plugin.highlights.isHighlightNote(f)) reindex();
            })
        );
        this.registerEvent(this.plugin.events.on('sync-end', () => reindex()));
        await this.loadHighlights();
        await this.render();
    }

    async onClose() {
        this.contentEl.empty();
    }

    private async loadHighlights() {
        this.all = await this.plugin.highlights.getAll();
    }

    private async render() {
        const root = this.contentEl;
        root.empty();
        const inner = root.createDiv({ cls: 'pb-dashboard-inner pb-hub-inner' });

        const header = inner.createDiv({ cls: 'pb-header' });
        const titles = header.createDiv({ cls: 'pb-header-titles' });
        titles.createDiv({ cls: 'pb-greeting', text: 'Commonplace book' });
        titles.createEl('h2', { cls: 'pb-title', text: 'Highlights' });
        const books = new Set(this.all.map(h => h.bookTitle));
        const notes = this.all.filter(h => h.note).length;
        titles.createDiv({ cls: 'pb-hub-stats', text: `${this.all.length} highlights · ${books.size} books · ${notes} with your notes` });
        const actions = header.createDiv({ cls: 'pb-header-actions' });
        const dash = actions.createEl('button', { cls: 'pb-icon-btn', attr: { 'aria-label': 'Open reading dashboard' } });
        setIcon(dash, 'layout-dashboard');
        dash.addEventListener('click', () => this.plugin.activateDashboardView());

        if (this.all.length === 0) {
            const empty = inner.createDiv({ cls: 'pb-empty-state' });
            setIcon(empty.createDiv({ cls: 'pb-empty-icon' }), 'highlighter');
            empty.createEl('h3', { text: 'No highlights yet' });
            empty.createEl('p', { text: 'Highlight passages on your Pocketbook and sync - they will all be collected here.' });
            return;
        }

        await this.renderReview(inner);
        this.renderToolbar(inner);
        this.countEl = inner.createDiv({ cls: 'pb-hub-count' });
        this.listEl = inner.createDiv({ cls: 'pb-hub-list' });
        this.renderList();
    }

    // ------------------------------------------------------------ daily review

    private async renderReview(container: HTMLElement) {
        const section = container.createDiv({ cls: 'pb-section pb-review' });
        const head = section.createDiv({ cls: 'pb-section-head' });
        head.createEl('h3', { cls: 'pb-section-title', text: 'Daily Review' });
        const progressEl = head.createDiv({ cls: 'pb-review-dots' });
        const body = section.createDiv();

        const { items, done } = await this.plugin.highlights.getDailyReview();
        const draw = async () => {
            progressEl.empty();
            items.forEach(h => progressEl.createDiv({ cls: `pb-review-dot ${done.has(h.uuid) ? 'is-done' : ''}` }));
            body.empty();
            const next = items.find(h => !done.has(h.uuid));
            if (!next) {
                const stats = await this.plugin.highlights.reviewStats();
                const fin = body.createDiv({ cls: 'pb-review-done' });
                setIcon(fin.createDiv({ cls: 'pb-review-done-icon' }), 'check');
                fin.createDiv({ cls: 'pb-review-done-title', text: "Today's review is complete" });
                fin.createDiv({
                    cls: 'pb-review-done-sub',
                    text: `${stats.reviewed} highlight${stats.reviewed === 1 ? '' : 's'} in rotation · ${stats.learned} well remembered. New ones come back tomorrow.`,
                });
                return;
            }
            const card = body.createDiv({ cls: 'pb-review-card' });
            card.style.setProperty('--hl', SWATCH[next.color] ?? 'var(--pb-gold)');
            card.createEl('blockquote', { cls: 'pb-review-quote', text: next.quote || next.note });
            if (next.note && next.quote) card.createDiv({ cls: 'pb-review-note', text: next.note });
            const src = card.createDiv({ cls: 'pb-review-source' });
            src.createSpan({ text: `— ${next.bookTitle}` });
            if (next.author) src.createSpan({ cls: 'pb-review-author', text: `, ${next.author}` });

            card.createDiv({ cls: 'pb-review-prompt', text: 'Do you remember this passage and why it mattered?' });
            const buttons = card.createDiv({ cls: 'pb-review-buttons' });
            const again = buttons.createEl('button', { cls: 'pb-review-btn' });
            setIcon(again.createSpan(), 'rotate-ccw');
            again.createSpan({ text: 'Show again soon' });
            const got = buttons.createEl('button', { cls: 'pb-review-btn is-primary' });
            setIcon(got.createSpan(), 'check');
            got.createSpan({ text: 'I remember' });
            const answer = async (remembered: boolean) => {
                await this.plugin.highlights.answer(next.uuid, remembered);
                done.add(next.uuid);
                draw();
            };
            again.addEventListener('click', () => answer(false));
            got.addEventListener('click', () => answer(true));
            const open = card.createEl('button', { cls: 'pb-text-btn pb-review-open', text: 'Open in note' });
            open.addEventListener('click', () => this.openInNote(next));
        };
        await draw();
    }

    // ------------------------------------------------------------ filters

    private renderToolbar(container: HTMLElement) {
        const bar = container.createDiv({ cls: 'pb-hub-toolbar' });

        const searchWrap = bar.createDiv({ cls: 'pb-hub-search' });
        setIcon(searchWrap.createSpan({ cls: 'pb-hub-search-icon' }), 'search');
        const search = searchWrap.createEl('input', { type: 'search', attr: { placeholder: 'Search highlights and notes…', 'aria-label': 'Search highlights' } });
        search.value = this.query;
        search.addEventListener(
            'input',
            debounce(() => {
                this.query = search.value;
                this.shown = 60;
                this.renderList();
            }, 150)
        );

        const bookSelect = bar.createEl('select', { cls: 'dropdown pb-hub-select', attr: { 'aria-label': 'Filter by book' } });
        bookSelect.createEl('option', { value: '', text: 'All books' });
        const counts = new Map<string, number>();
        for (const h of this.all) counts.set(h.bookTitle, (counts.get(h.bookTitle) || 0) + 1);
        [...counts.entries()].sort((a, b) => a[0].localeCompare(b[0])).forEach(([title, n]) => bookSelect.createEl('option', { value: title, text: `${title} (${n})` }));
        bookSelect.value = this.book;
        bookSelect.addEventListener('change', () => {
            this.book = bookSelect.value;
            this.shown = 60;
            this.renderList();
        });

        const sortSelect = bar.createEl('select', { cls: 'dropdown pb-hub-select', attr: { 'aria-label': 'Sort highlights' } });
        ([['newest', 'Newest first'], ['oldest', 'Oldest first'], ['book', 'By book'], ['longest', 'Longest first']] as [Sort, string][]).forEach(([v, t]) =>
            sortSelect.createEl('option', { value: v, text: t })
        );
        sortSelect.value = this.sort;
        sortSelect.addEventListener('change', () => {
            this.sort = sortSelect.value as Sort;
            this.renderList();
        });

        const chips = bar.createDiv({ cls: 'pb-hub-chips' });
        const colors = [...new Set(this.all.map(h => h.color).filter(Boolean))];
        for (const c of colors) {
            const chip = chips.createEl('button', { cls: `pb-chip ${this.colors.has(c) ? 'is-active' : ''}`, attr: { 'aria-pressed': String(this.colors.has(c)) } });
            chip.createSpan({ cls: 'pb-chip-swatch' }).style.background = SWATCH[c] ?? c;
            chip.createSpan({ text: c });
            chip.addEventListener('click', () => {
                if (this.colors.has(c)) this.colors.delete(c);
                else this.colors.add(c);
                chip.toggleClass('is-active', this.colors.has(c));
                chip.setAttr('aria-pressed', String(this.colors.has(c)));
                this.renderList();
            });
        }
        const notesChip = chips.createEl('button', { cls: `pb-chip ${this.notesOnly ? 'is-active' : ''}`, attr: { 'aria-pressed': String(this.notesOnly) } });
        setIcon(notesChip.createSpan({ cls: 'pb-chip-icon' }), 'message-square');
        notesChip.createSpan({ text: 'with my notes' });
        notesChip.addEventListener('click', () => {
            this.notesOnly = !this.notesOnly;
            notesChip.toggleClass('is-active', this.notesOnly);
            notesChip.setAttr('aria-pressed', String(this.notesOnly));
            this.renderList();
        });
    }

    private filtered(): HighlightItem[] {
        const q = this.query.trim().toLowerCase();
        const terms = q.split(/\s+/).filter(Boolean);
        let list = this.all.filter(
            h =>
                (!this.book || h.bookTitle === this.book) &&
                (this.colors.size === 0 || this.colors.has(h.color)) &&
                (!this.notesOnly || !!h.note) &&
                terms.every(t => `${h.quote} ${h.note} ${h.bookTitle} ${h.author}`.toLowerCase().includes(t))
        );
        switch (this.sort) {
            case 'oldest':
                list = [...list].sort((a, b) => (a.created ?? 0) - (b.created ?? 0));
                break;
            case 'book':
                list = [...list].sort((a, b) => a.bookTitle.localeCompare(b.bookTitle) || a.line - b.line);
                break;
            case 'longest':
                list = [...list].sort((a, b) => b.quote.length - a.quote.length);
                break;
        }
        return list;
    }

    // ------------------------------------------------------------ list

    private renderList() {
        if (!this.listEl) return;
        const list = this.filtered();
        this.listEl.empty();
        this.countEl?.setText(list.length === this.all.length ? `${list.length} highlights` : `${list.length} of ${this.all.length} highlights`);

        if (list.length === 0) {
            this.listEl.createDiv({ cls: 'pb-empty-inline', text: 'No highlights match these filters.' });
            return;
        }
        const terms = this.query.trim().toLowerCase().split(/\s+/).filter(Boolean);
        for (const h of list.slice(0, this.shown)) this.renderCard(this.listEl, h, terms);

        if (list.length > this.shown) {
            const more = this.listEl.createEl('button', { cls: 'pb-hub-more', text: `Show more (${list.length - this.shown})` });
            more.addEventListener('click', () => {
                this.shown += 60;
                this.renderList();
            });
        }
    }

    private renderCard(container: HTMLElement, h: HighlightItem, terms: string[]) {
        const card = container.createDiv({ cls: 'pb-hl-card' });
        card.style.setProperty('--hl', SWATCH[h.color] ?? 'var(--pb-gold)');

        const quote = card.createEl('blockquote', { cls: 'pb-hl-quote' });
        this.withMarks(quote, h.quote, terms);
        if (h.note) {
            const note = card.createDiv({ cls: 'pb-hl-note' });
            setIcon(note.createSpan({ cls: 'pb-hl-note-icon' }), 'message-square');
            this.withMarks(note.createSpan(), h.note, terms);
        }

        const foot = card.createDiv({ cls: 'pb-hl-foot' });
        const cover = foot.createDiv({ cls: 'pb-hl-cover' });
        const coverSrc = this.plugin.covers.getLocalSrc(h.bookTitle);
        if (coverSrc) cover.createEl('img', { attr: { src: coverSrc, alt: '' } });
        else cover.createSpan({ text: h.bookTitle.charAt(0) });
        const meta = foot.createDiv({ cls: 'pb-hl-meta' });
        const bookLink = meta.createEl('button', { cls: 'pb-hl-book', text: h.bookTitle, attr: { 'aria-label': `Show only highlights from ${h.bookTitle}` } });
        bookLink.addEventListener('click', () => {
            this.book = h.bookTitle;
            const select = this.contentEl.querySelector('.pb-hub-select') as HTMLSelectElement | null;
            if (select) select.value = h.bookTitle;
            this.renderList();
        });
        meta.createDiv({ cls: 'pb-hl-date', text: [h.author, h.created ? relativeTime(h.created) : ''].filter(Boolean).join(' · ') });

        const actions = foot.createDiv({ cls: 'pb-hl-actions' });
        const btn = (icon: string, label: string, onClick: () => void) => {
            const b = actions.createEl('button', { cls: 'pb-icon-btn', attr: { 'aria-label': label } });
            setIcon(b, icon);
            b.addEventListener('click', onClick);
        };
        btn('file-text', 'Open in note', () => this.openInNote(h));
        btn('copy', 'Copy quote', async () => {
            await navigator.clipboard.writeText(`> ${h.quote.replace(/\n/g, '\n> ')}\n> — ${h.bookTitle}${h.author ? ', ' + h.author : ''}`);
            new Notice('Quote copied');
        });
        btn('image', 'Create quote card', async () => {
            const file = await createQuoteCard(this.app, this.plugin, h);
            if (file) this.app.workspace.getLeaf('tab').openFile(file);
        });
    }

    /** Render text with search terms marked. */
    private withMarks(el: HTMLElement, text: string, terms: string[]) {
        if (terms.length === 0) {
            el.setText(text);
            return;
        }
        const re = new RegExp(`(${terms.map(t => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`, 'gi');
        for (const part of text.split(re)) {
            if (part && terms.includes(part.toLowerCase())) el.createEl('mark', { text: part });
            else if (part) el.appendText(part);
        }
    }

    private async openInNote(h: HighlightItem) {
        const file = this.app.vault.getAbstractFileByPath(h.path);
        if (!(file instanceof TFile)) return;
        await this.app.workspace.getLeaf('tab').openFile(file, { eState: { line: h.line } });
    }
}
