import { Modal, App } from 'obsidian';
import PocketbookCloudHighlightsImporterPlugin from '../main';
import { BookWithProgress } from '../tracker/ReadingStats';
import { BookDetailModal } from './BookDetailModal';

/**
 * Finished books, newest finish first, grouped by year.
 */
export class CompletedBooksModal extends Modal {
    constructor(app: App, private plugin: PocketbookCloudHighlightsImporterPlugin, private books: BookWithProgress[]) {
        super(app);
    }

    onOpen() {
        const { contentEl, modalEl, titleEl } = this;
        modalEl.addClass('pb-completed-modal');
        titleEl.setText('Finished books');

        // When was each book finished? (from the reading history)
        const finishedAt = new Map<string, number>();
        for (const a of this.plugin.tracker.getDatabase().getAllActivities()) {
            if (a.type !== 'finished') continue;
            finishedAt.set(a.bookId, Math.max(finishedAt.get(a.bookId) || 0, a.timestamp || Date.parse(a.date)));
        }

        const goal = this.plugin.settings.yearlyGoal || 20;
        const year = new Date().getFullYear();
        const thisYear = this.books.filter(b => new Date(finishedAt.get(b.bookId) || 0).getFullYear() === year).length;
        contentEl.createDiv({
            cls: 'pb-completed-summary',
            text: this.books.length === 0
                ? 'No finished books yet - keep reading!'
                : `${this.books.length} finished in total · ${thisYear} of ${goal} this year`,
        });
        if (this.books.length === 0) return;

        const groups = new Map<string, BookWithProgress[]>();
        const sorted = [...this.books].sort((a, b) => (finishedAt.get(b.bookId) || 0) - (finishedAt.get(a.bookId) || 0));
        for (const book of sorted) {
            const t = finishedAt.get(book.bookId);
            const key = t ? String(new Date(t).getFullYear()) : 'Earlier';
            if (!groups.has(key)) groups.set(key, []);
            groups.get(key)!.push(book);
        }

        for (const [label, books] of groups) {
            const section = contentEl.createDiv({ cls: 'pb-completed-group' });
            section.createEl('h4', { text: `${label} · ${books.length}` });
            const grid = section.createDiv({ cls: 'pb-completed-grid' });
            for (const book of books) this.renderCard(grid, book, finishedAt.get(book.bookId));
        }
    }

    private renderCard(grid: HTMLElement, book: BookWithProgress, finished?: number) {
        const card = grid.createDiv({ cls: 'pb-completed-card', attr: { role: 'button', tabindex: '0', 'aria-label': book.title } });
        const cover = card.createDiv({ cls: 'pb-completed-cover' });
        this.plugin.covers.render(cover, book.title, book.coverUrl);
        cover.createDiv({ cls: 'pb-completed-badge', text: '✓' });
        card.createDiv({ cls: 'pb-completed-title', text: book.title });
        if (book.authors) card.createDiv({ cls: 'pb-completed-author', text: book.authors });
        if (finished) {
            card.createDiv({
                cls: 'pb-completed-date',
                text: new Date(finished).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }),
            });
        }
        const open = () => {
            const full = this.plugin.tracker.getCachedBooks().find(b => b.fast_hash === book.bookId);
            if (full) new BookDetailModal(this.app, this.plugin, full).open();
        };
        card.addEventListener('click', open);
        card.addEventListener('keydown', e => {
            if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                open();
            }
        });
    }

    onClose() {
        this.contentEl.empty();
    }
}
