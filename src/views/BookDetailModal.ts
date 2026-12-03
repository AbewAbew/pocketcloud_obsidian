import { App, Modal, Notice, TFile, setIcon } from 'obsidian';
import PocketbookCloudHighlightsImporterPlugin from '../main';
import { PocketbookCloudBook } from '../apiclient';
import { HardcoverClient, HardcoverBook } from '../hardcover';
import { GoodreadsBookData } from '../goodreads';
import { WishlistBook } from '../tracker/WishlistManager';
import { ConfirmModal } from './ConfirmModal';
import { bookProgress, bookTitle, firstAuthor, displayAuthors } from '../utils/books';

/**
 * Book details: cover, progress, ratings, description, your notes, reviews and similar books.
 */
export class BookDetailModal extends Modal {
    private plugin: PocketbookCloudHighlightsImporterPlugin;
    private book: PocketbookCloudBook;
    private hardcoverData: HardcoverBook | null = null;
    private goodreadsData: GoodreadsBookData | null = null;
    private isLoadingHardcover = false;
    private isLoadingGoodreads = false;
    private displayedReviewsCount = 5;
    private noteFile: TFile | null = null;
    private highlightCount = 0;
    private pageCount: number | undefined;

    private isPreview = false;
    private wishlistBook: WishlistBook | null = null;
    private isInWishlist = false;

    constructor(app: App, plugin: PocketbookCloudHighlightsImporterPlugin, book: PocketbookCloudBook, isPreview = false, wishlistBook?: WishlistBook) {
        super(app);
        this.plugin = plugin;
        this.book = book;
        this.isPreview = isPreview;
        this.wishlistBook = wishlistBook || null;
        this.displayedReviewsCount = this.plugin.settings.goodreadsReviewsLimit || 5;
    }

    private get isLibraryBook(): boolean {
        return !this.isPreview && !this.isInWishlist;
    }

    async onOpen() {
        const wishlistManager = this.plugin.tracker.getWishlistManager();
        if (this.isPreview && this.wishlistBook?.goodreadsId) {
            this.isInWishlist = await wishlistManager.isInWishlist(this.wishlistBook.goodreadsId);
        } else if (this.book.read_status === 'wishlist') {
            this.isInWishlist = true;
        }

        this.modalEl.addClass('pocketbook-book-detail-modal', 'pb-detail-modal');
        this.contentEl.addClass('book-detail-modal-content');

        // Start fetching right away, in parallel with the local lookups
        const title = bookTitle(this.book);
        const author = firstAuthor(this.book);
        const jobs: Promise<void>[] = [this.fetchGoodreadsData(title, author)];
        if (this.plugin.settings.hardcover_api_key) jobs.push(this.fetchHardcoverData(title, author));

        if (this.isLibraryBook) {
            this.noteFile = await this.plugin.importer.findNoteForBook(this.book);
            if (this.noteFile) {
                const content = await this.app.vault.cachedRead(this.noteFile);
                this.highlightCount = (content.match(/%%begin-highlight-/g) || []).length;
            }
            this.pageCount = await this.plugin.tracker.getDatabase().getBookPageCount(this.book.fast_hash);
        }

        // Cached books answer within a few ms: wait briefly so the modal is built once, complete,
        // instead of a placeholder render immediately followed by a full rebuild.
        await Promise.race([Promise.all(jobs), new Promise(r => window.setTimeout(r, 180))]);
        this.ready = true;
        this.render();
        await Promise.all(jobs);
    }

    private ready = false;

    private async fetchHardcoverData(title: string, author: string) {
        this.isLoadingHardcover = true;
        try {
            const client = new HardcoverClient(this.plugin.settings.hardcover_api_key);
            this.hardcoverData = await client.findBook(title, author);
        } catch (error) {
            console.error('[BookDetail] Failed to fetch Hardcover data:', error);
        } finally {
            this.isLoadingHardcover = false;
            this.render();
        }
    }

    private async fetchGoodreadsData(title: string, author: string, bustCache = false) {
        this.isLoadingGoodreads = true;
        try {
            this.goodreadsData = await this.plugin.goodreads.findBook(title, author, bustCache);
        } catch (error) {
            console.error('[BookDetail] Failed to fetch Goodreads data:', error);
        } finally {
            this.isLoadingGoodreads = false;
            this.render();
        }
    }

    private renderQueued = false;
    private hasRendered = false;
    private scrollPos = 0;

    /**
     * Re-render at most once per frame. Data arrives in bursts (Goodreads, Hardcover, refresh),
     * and every rebuild costs a layout pass of everything underneath the modal.
     */
    private render() {
        if (!this.ready || this.renderQueued) return;
        if (!this.hasRendered) {
            this.renderNow();
            return;
        }
        this.renderQueued = true;
        window.requestAnimationFrame(() => {
            this.renderQueued = false;
            this.renderNow();
        });
    }

    private renderNow() {
        const { contentEl } = this;
        // Reading scrollTop forces a synchronous layout - only do it once something was rendered
        // and we are tracking a real scroll position (kept up to date by a passive listener).
        const scroll = this.scrollPos;
        if (!this.hasRendered) {
            contentEl.addEventListener('scroll', () => (this.scrollPos = contentEl.scrollTop), { passive: true });
        }
        this.hasRendered = true;
        contentEl.empty();

        const title = bookTitle(this.book);
        const hc = this.hardcoverData;
        const gr = this.goodreadsData;

        const container = contentEl.createDiv({ cls: 'book-detail-container pb-detail' });

        // Cover: Hardcover > saved cover > Goodreads > Pocketbook
        const remoteCover = hc?.image?.url || gr?.coverUrl || this.book.metadata?.cover?.[0]?.path;
        const localSrc = this.plugin.covers.getLocalSrc(this.book.title);
        const heroSrc = hc?.image?.url || localSrc || gr?.coverUrl;
        if (heroSrc) {
            const hero = container.createDiv({ cls: 'book-detail-hero-backdrop' });
            hero.style.backgroundImage = `url("${heroSrc}")`;
        }

        const coverCol = container.createDiv({ cls: 'book-detail-cover pb-detail-cover' });
        if (hc?.image?.url) {
            coverCol.createEl('img', { attr: { src: hc.image.url, alt: title } });
        } else {
            this.plugin.covers.render(coverCol, this.book.title, remoteCover, { cls: '' });
        }

        const progress = bookProgress(this.book);
        if (progress > 0 && this.book.read_status !== 'wishlist') {
            const p = coverCol.createDiv({ cls: 'detail-progress' });
            p.createDiv({ cls: 'detail-progress-bar' }).createDiv({ cls: 'detail-progress-fill' }).style.width = `${progress}%`;
            const pages = this.pageCount ? ` · page ${Math.round((progress / 100) * this.pageCount)} of ${this.pageCount}` : '';
            p.createDiv({ cls: 'detail-progress-text', text: progress >= 100 ? 'Finished ✓' : `${progress}% read${pages}` });
        }

        // ---------------- info column
        const info = container.createDiv({ cls: 'book-detail-info' });
        const titleRow = info.createDiv({ cls: 'book-detail-title-container' });
        titleRow.createEl('h2', { text: title, cls: 'book-detail-title' });
        this.renderTitleActions(titleRow);

        info.createEl('p', { text: `by ${displayAuthors(this.book) || gr?.author || 'Unknown author'}`, cls: 'book-detail-author' });

        // Ratings
        if (gr && gr.averageRating > 0) {
            const rating = info.createDiv({ cls: 'book-detail-ratings' });
            const stars = rating.createSpan({ cls: 'pb-stars', attr: { 'aria-label': `${gr.averageRating.toFixed(2)} out of 5` } });
            stars.style.setProperty('--rating', String(gr.averageRating));
            rating.createSpan({ cls: 'rating-score', text: gr.averageRating.toFixed(2) });
            rating.createSpan({ cls: 'rating-count', text: `${gr.ratingsCount.toLocaleString()} ratings on Goodreads` });
        } else if (this.isLoadingGoodreads) {
            info.createDiv({ cls: 'pb-skeleton pb-skeleton-line', attr: { 'aria-label': 'Loading rating' } });
        }

        // Actions: your notes, read in Pocketbook
        if (this.isLibraryBook) this.renderActions(info);

        // Genres
        const genres = hc ? new HardcoverClient(this.plugin.settings.hardcover_api_key).getGenres(hc) : gr?.genres ?? [];
        if (genres.length > 0) {
            const g = info.createDiv({ cls: 'book-detail-genres' });
            genres.slice(0, 6).forEach(genre => g.createEl('span', { text: genre, cls: 'genre-tag' }));
        }

        // Description
        const description = hc?.description || gr?.description || '';
        if (description) {
            const desc = info.createDiv({ cls: 'book-detail-description' });
            desc.createEl('h4', { text: 'Description' });
            const text = desc.createEl('p', { text: description, cls: 'pb-description-text' });
            if (description.length > 600) {
                text.addClass('is-clamped');
                const more = desc.createEl('button', { cls: 'pb-text-btn', text: 'Show more' });
                more.addEventListener('click', () => {
                    const clamped = text.toggleClass('is-clamped', !text.hasClass('is-clamped'));
                    more.setText(text.hasClass('is-clamped') ? 'Show more' : 'Show less');
                    return clamped;
                });
            }
        } else if (this.isLoadingGoodreads || this.isLoadingHardcover) {
            const sk = info.createDiv({ cls: 'book-detail-description' });
            for (let i = 0; i < 3; i++) sk.createDiv({ cls: 'pb-skeleton pb-skeleton-line' });
        }

        // Facts
        const meta = info.createDiv({ cls: 'book-detail-meta' });
        const year = hc?.release_date ? new Date(hc.release_date).getFullYear() : gr?.publishedYear || Number(this.book.metadata?.year) || null;
        if (year) this.addMetaItem(meta, 'Published', String(year));
        const sourcePages = hc?.pages || gr?.pageCount || null;
        if (sourcePages || this.pageCount) this.addMetaItem(meta, 'Pages', String(this.pageCount || sourcePages));
        if (hc?.users_read_count) this.addMetaItem(meta, 'Readers', hc.users_read_count.toLocaleString());
        if (this.highlightCount > 0) this.addMetaItem(meta, 'Highlights', String(this.highlightCount));

        // Offer the real page count (makes page/streak estimates exact)
        if (this.isLibraryBook && sourcePages && sourcePages !== this.pageCount) {
            const offer = info.createDiv({ cls: 'pb-page-offer' });
            offer.createSpan({
                text: this.pageCount
                    ? `Your page count is ${this.pageCount}; this edition has ${sourcePages}.`
                    : `Page estimates use ${this.plugin.settings.estimatedPagesPerBook || 300} pages for this book.`,
            });
            const use = offer.createEl('button', { cls: 'pb-text-btn', text: `Use ${sourcePages} pages` });
            use.addEventListener('click', async () => {
                await this.plugin.tracker.getDatabase().setBookPageCount(this.book.fast_hash, sourcePages);
                this.pageCount = sourcePages;
                this.plugin.events.trigger('data-changed');
                new Notice(`${title}: ${sourcePages} pages`);
                this.render();
            });
        }

        // Links
        const links = info.createDiv({ cls: 'book-detail-link' });
        if (hc?.slug) {
            const a = links.createEl('a', { text: 'Hardcover', href: new HardcoverClient('').getBookUrl(hc.slug), cls: 'hardcover-link' });
            a.setAttr('target', '_blank');
        }
        if (gr?.goodreadsUrl) {
            const a = links.createEl('a', { text: 'Goodreads', href: gr.goodreadsUrl, cls: 'hardcover-link' });
            a.setAttr('target', '_blank');
        }

        // Reviews and similar books are below the fold and are the most expensive part to lay out:
        // build them only when the reader scrolls towards them.
        const lower = contentEl.createDiv({ cls: 'pb-detail-lower' });
        const fillLower = () => {
            this.lowerRevealed = true;
            lower.empty();
            this.renderReviews(lower);
            this.renderSimilar(lower);
        };
        if (this.lowerRevealed || scroll > 0) {
            fillLower();
        } else {
            // after the opening animation (when the browser is idle), or as soon as the reader scrolls
            lower.addClass('is-pending');
            let done = false;
            const reveal = () => {
                if (done || !lower.isConnected) return;
                done = true;
                contentEl.removeEventListener('scroll', reveal);
                lower.removeClass('is-pending');
                fillLower();
            };
            contentEl.addEventListener('scroll', reveal, { passive: true, once: true });
            const idle = (window as any).requestIdleCallback as ((cb: () => void, o?: { timeout: number }) => number) | undefined;
            window.setTimeout(() => (idle ? idle(reveal, { timeout: 400 }) : reveal()), 280);
        }
        if (scroll > 0) contentEl.scrollTop = scroll;
    }

    private lowerRevealed = false;

    private renderTitleActions(titleRow: HTMLElement) {
        if (this.isPreview && !this.isInWishlist) {
            const addBtn = titleRow.createEl('button', { cls: 'mod-cta wishlist-add-btn', text: 'Add to wishlist' });
            addBtn.addEventListener('click', async e => {
                e.stopPropagation();
                if (!this.wishlistBook) return;
                await this.plugin.tracker.getWishlistManager().addToWishlist(this.wishlistBook);
                this.isInWishlist = true;
                this.close();
            });
        } else if (this.isInWishlist) {
            const removeBtn = titleRow.createEl('button', { cls: 'wishlist-remove-btn', text: 'Remove from wishlist' });
            removeBtn.addEventListener('click', async e => {
                e.stopPropagation();
                await this.plugin.tracker.getWishlistManager().removeFromWishlist(this.wishlistBook?.id || this.book.id);
                this.isInWishlist = false;
                this.close();
            });
        }

        if (!this.isLibraryBook) return;

        const refreshBtn = titleRow.createEl('button', { cls: 'metadata-refresh-btn', attr: { 'aria-label': 'Fetch fresh data from Goodreads' } });
        setIcon(refreshBtn, 'refresh-cw');
        refreshBtn.addEventListener('click', async e => {
            e.stopPropagation();
            refreshBtn.addClass('spinning');
            this.goodreadsData = null;
            this.isLoadingGoodreads = true;
            this.render();
            await this.fetchGoodreadsData(bookTitle(this.book), firstAuthor(this.book), true);
        });

        const abandonBtn = titleRow.createEl('button', { cls: 'metadata-refresh-btn abandon-btn', attr: { 'aria-label': 'Forget this book (clear its reading history)' } });
        setIcon(abandonBtn, 'trash-2');
        abandonBtn.addEventListener('click', async e => {
            e.stopPropagation();
            const title = bookTitle(this.book);
            const ok = await ConfirmModal.ask(this.app, {
                title: `Forget "${title}"?`,
                message: 'All reading history and the page count for this book are removed from your statistics, heatmap and streaks.\n\nYour highlights note is kept. This cannot be undone.',
                confirmText: 'Forget book',
                danger: true,
            });
            if (!ok) return;
            await this.plugin.tracker.getDatabase().deleteActivitiesForBook(this.book.fast_hash);
            this.plugin.events.trigger('data-changed');
            new Notice(`Reading history cleared for ${title}`);
        });
    }

    private renderActions(info: HTMLElement) {
        const actions = info.createDiv({ cls: 'pb-detail-actions' });
        if (this.noteFile) {
            const note = actions.createEl('button', { cls: 'pb-action-btn is-primary' });
            setIcon(note.createSpan(), 'highlighter');
            note.createSpan({ text: this.highlightCount ? `Open notes · ${this.highlightCount} highlight${this.highlightCount === 1 ? '' : 's'}` : 'Open notes' });
            note.addEventListener('click', () => {
                this.app.workspace.getLeaf('tab').openFile(this.noteFile!);
                this.close();
            });
        }
        const read = actions.createEl('a', {
            cls: 'pb-action-btn',
            href: `https://cloud.pocketbook.digital/reader_new/?${this.book.fast_hash}`,
            attr: { target: '_blank' },
        });
        setIcon(read.createSpan(), 'book-open');
        read.createSpan({ text: 'Read in Pocketbook Cloud' });
    }

    private renderReviews(contentEl: HTMLElement) {
        const gr = this.goodreadsData;
        if (gr && gr.reviews.length > 0) {
            const section = contentEl.createDiv({ cls: 'book-detail-reviews-section' });
            section.createEl('h3', { text: 'Community reviews' });
            for (const review of gr.reviews.slice(0, this.displayedReviewsCount)) {
                const card = section.createDiv({ cls: 'review-card' });
                const header = card.createDiv({ cls: 'review-header' });
                header.createEl('span', { text: review.reviewerName, cls: 'reviewer-name' });
                if (review.rating > 0) {
                    const stars = header.createSpan({ cls: 'pb-stars is-small review-rating', attr: { 'aria-label': `${review.rating} stars` } });
                    stars.style.setProperty('--rating', String(review.rating));
                }
                header.createEl('span', { text: review.date, cls: 'review-date' });

                const body = review.body || '';
                if (review.spoiler) {
                    const spoiler = card.createDiv({ cls: 'review-spoiler' });
                    spoiler.createEl('button', { text: 'Contains spoilers - show review' }).addEventListener('click', () => {
                        spoiler.empty();
                        this.reviewBody(spoiler, body);
                    });
                } else {
                    this.reviewBody(card, body);
                }
            }
            if (this.displayedReviewsCount < gr.reviews.length) {
                const more = section.createEl('button', { text: `Show more reviews (${gr.reviews.length - this.displayedReviewsCount} more)`, cls: 'goodreads-load-more-btn' });
                more.addEventListener('click', () => {
                    this.displayedReviewsCount += 5;
                    this.render();
                });
            } else {
                const link = section.createEl('a', { text: 'See all reviews on Goodreads', href: gr.goodreadsUrl, cls: 'goodreads-link' });
                link.setAttr('target', '_blank');
            }
        } else if (this.isLoadingGoodreads) {
            const section = contentEl.createDiv({ cls: 'book-detail-reviews-section' });
            section.createEl('h3', { text: 'Community reviews' });
            for (let i = 0; i < 2; i++) section.createDiv({ cls: 'review-card pb-skeleton pb-skeleton-card' });
        }
    }

    /** Long reviews: only the opening is put on the page (laying out thousands of hidden words is slow). */
    private reviewBody(container: HTMLElement, body: string) {
        if (body.length <= 700) {
            container.createEl('p', { text: body, cls: 'review-body' });
            return;
        }
        const cut = body.lastIndexOf(' ', 600);
        const p = container.createEl('p', { text: body.slice(0, cut > 400 ? cut : 600).trimEnd() + '…', cls: 'review-body' });
        const more = container.createEl('button', { cls: 'pb-text-btn', text: 'Read full review' });
        more.addEventListener('click', () => {
            p.setText(body);
            more.remove();
        });
    }

    private renderSimilar(contentEl: HTMLElement) {
        const gr = this.goodreadsData;
        if (!gr) return;
        const section = contentEl.createDiv({ cls: 'similar-books-section' });
        section.createEl('h3', { text: 'Readers also enjoyed', cls: 'similar-books-header' });
        const row = section.createDiv({ cls: 'similar-books-container' });
        if (!gr.similarBooks?.length) {
            row.createDiv({ cls: 'no-similar-books', text: 'No similar books found.' });
            return;
        }
        for (const book of gr.similarBooks) {
            const card = row.createEl('a', { href: book.goodreadsUrl, cls: 'similar-book-card', attr: { target: '_blank', 'aria-label': `${book.title} by ${book.author}` } });
            if (book.coverUrl) card.createEl('img', { attr: { src: book.coverUrl, alt: '', loading: 'lazy' }, cls: 'similar-book-cover' });
            else card.createDiv({ cls: 'similar-book-cover cover-placeholder', text: book.title.charAt(0) });
            card.createDiv({ text: book.title, cls: 'similar-book-title', attr: { title: book.title } });
            card.createDiv({ text: book.author, cls: 'similar-book-author' });
        }
    }

    private addMetaItem(container: HTMLElement, label: string, value: string) {
        const item = container.createDiv({ cls: 'meta-item' });
        item.createEl('span', { text: label, cls: 'meta-label' });
        item.createEl('span', { text: value, cls: 'meta-value' });
    }

    onClose() {
        this.contentEl.empty();
    }
}
