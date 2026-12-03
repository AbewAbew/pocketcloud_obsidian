import { App, Modal, TFile, Notice, Setting, Platform, setIcon } from 'obsidian';
import PocketbookCloudHighlightsImporterPlugin from '../main';
import { PocketbookCloudBook } from '../apiclient';
import { BookDetailModal } from './BookDetailModal';
import { AddBookModal } from './AddBookModal';
import { bookProgress, isCompleted, firstAuthor, bookTitle } from '../utils/books';
import { debounce } from '../utils/concurrency';

/**
 * Simple modal for entering page count
 */
class PageCountModal extends Modal {
    private result: number | null = null;
    private onSubmit: (result: number | null) => void;
    private bookTitle: string;
    private currentValue: string;

    constructor(app: App, bookTitle: string, currentValue: string, onSubmit: (result: number | null) => void) {
        super(app);
        this.bookTitle = bookTitle;
        this.currentValue = currentValue;
        this.onSubmit = onSubmit;
    }

    onOpen() {
        const { contentEl } = this;
        contentEl.createEl('h3', { text: `Set Page Count` });
        contentEl.createEl('p', { text: this.bookTitle, cls: 'page-count-book-title' });

        const inputContainer = contentEl.createDiv({ cls: 'page-count-input-container' });
        const input = inputContainer.createEl('input', {
            type: 'number',
            placeholder: 'Enter page count...',
            value: this.currentValue,
            cls: 'page-count-modal-input'
        });
        input.focus();
        input.select();

        const buttonContainer = contentEl.createDiv({ cls: 'page-count-buttons' });

        const cancelBtn = buttonContainer.createEl('button', { text: 'Cancel' });
        cancelBtn.addEventListener('click', () => {
            this.close();
        });

        const saveBtn = buttonContainer.createEl('button', { text: 'Save', cls: 'mod-cta' });
        saveBtn.addEventListener('click', () => {
            const value = parseInt(input.value);
            if (value > 0) {
                this.result = value;
            }
            this.close();
        });

        input.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                const value = parseInt(input.value);
                if (value > 0) {
                    this.result = value;
                }
                this.close();
            } else if (e.key === 'Escape') {
                this.close();
            }
        });
    }

    onClose() {
        const { contentEl } = this;
        contentEl.empty();
        this.onSubmit(this.result);
    }
}

/**
 * Modal displaying all books in the library
 */
export class LibraryModal extends Modal {
    private plugin: PocketbookCloudHighlightsImporterPlugin;
    private books: PocketbookCloudBook[];
    private filteredBooks: PocketbookCloudBook[];
    private wishlistBooks: PocketbookCloudBook[] = [];
    private currentFilter: 'all' | 'reading' | 'completed' | 'not-started' | 'wishlist' = 'all';
    private searchQuery = '';
    private sortBy: 'recent' | 'title' | 'author' | 'progress' = 'recent';
    private resizeHandler: () => void;
    private lastRowSize = 0;
    private viewMode: 'grid' | 'spine' = 'grid';
    private poppedBookId: string | null = null;
    private spineColorCache = new Map<string, string>();
    private spineDismissHandler: ((e: MouseEvent) => void) | null = null;

    private static readonly FALLBACK_SPINE_COLORS = [
        '#8B4513', // SaddleBrown
        '#2F4F4F', // DarkSlateGray
        '#800020', // Burgundy
        '#1B3F8B', // Deep Blue
        '#2E8B57', // SeaGreen
        '#4A4A4A', // Charcoal
        '#704214', // Sepia
        '#556B2F', // DarkOliveGreen
        '#6B3A2E', // Brown-Red
        '#483D8B', // DarkSlateBlue
        '#8B6914', // DarkGoldenrod
        '#2C3E50', // Midnight Blue
    ];

    constructor(app: App, plugin: PocketbookCloudHighlightsImporterPlugin, books: PocketbookCloudBook[]) {
        super(app);
        this.plugin = plugin;
        this.books = books;
        this.filteredBooks = books;
    }

    async onOpen() {
        const { contentEl, modalEl } = this;
        // Add class to modal shell for wider styling
        modalEl.addClass('pocketbook-library-modal');
        contentEl.addClass('library-modal');

        // Reconcile wishlist with owned books to remove duplicates
        await this.plugin.tracker.reconcileWishlist(this.books);

        // Load wishlist
        this.wishlistBooks = await this.plugin.tracker.getWishlistAsBooks();

        try {
            const saved = window.localStorage.getItem('pocketbook-library-view');
            if (saved) {
                const parsed = JSON.parse(saved);
                if (parsed.viewMode === 'grid' || parsed.viewMode === 'spine') this.viewMode = parsed.viewMode;
                if (['recent', 'title', 'author', 'progress'].includes(parsed.sortBy)) this.sortBy = parsed.sortBy;
            }
        } catch {
            // ignore
        }

        this.applyFilters();
        this.render();

        // Re-layout on resize, but only when the number of books per row actually changes
        this.resizeHandler = debounce(() => {
            const perRow = this.viewMode === 'spine' ? this.calculateSpineBooksPerRow() : this.calculateBooksPerRow();
            if (perRow === this.lastRowSize) return;
            const bookshelf = contentEl.querySelector('.library-bookshelf') as HTMLElement;
            if (bookshelf) this.renderBooks(bookshelf);
        }, 150);
        window.addEventListener('resize', this.resizeHandler);
    }

    private persistView() {
        try {
            window.localStorage.setItem('pocketbook-library-view', JSON.stringify({ viewMode: this.viewMode, sortBy: this.sortBy }));
        } catch {
            // ignore
        }
    }

    private render() {
        const { contentEl } = this;
        contentEl.empty();
        this.persistView();



        // Crown Molding (Top of the Cabinet) - Contains Search and Filters
        const crownMolding = contentEl.createDiv({ cls: 'library-crown-molding' });

        // Search bar (embedded in molding)
        const searchContainer = crownMolding.createDiv({ cls: 'library-search' });
        const searchInput = searchContainer.createEl('input', {
            type: 'text',
            placeholder: 'Search library...',
            cls: 'library-search-input'
        });
        searchInput.value = this.searchQuery;
        searchInput.setAttr('aria-label', 'Search library');
        searchInput.addEventListener('input', debounce((e: Event) => {
            this.searchQuery = (e.target as HTMLInputElement).value;
            this.applyFilters();
            const bookshelf = contentEl.querySelector('.library-bookshelf') as HTMLElement;
            if (bookshelf) this.renderBooks(bookshelf);
        }, 120));
        // Don't pop the on-screen keyboard open on phones/tablets
        if (!Platform.isMobile) window.setTimeout(() => searchInput.focus(), 50);

        // Close button that lives in the toolbar (shown on phones instead of the floating one)
        const closeBtn = crownMolding.createEl('button', { cls: 'library-close-btn', attr: { 'aria-label': 'Close library' } });
        setIcon(closeBtn, 'x');
        closeBtn.addEventListener('click', () => this.close());

        // Sort
        const sortSelect = crownMolding.createEl('select', { cls: 'dropdown library-sort', attr: { 'aria-label': 'Sort books' } });
        const sorts: [typeof this.sortBy, string][] = [
            ['recent', 'Recently read'],
            ['title', 'Title'],
            ['author', 'Author'],
            ['progress', 'Progress'],
        ];
        for (const [value, label] of sorts) sortSelect.createEl('option', { value, text: label });
        sortSelect.value = this.sortBy;
        sortSelect.addEventListener('change', () => {
            this.sortBy = sortSelect.value as typeof this.sortBy;
            this.applyFilters();
            this.render();
        });

        // Filter tabs (embedded in molding)
        const filterTabs = crownMolding.createDiv({ cls: 'library-filters' });
        const filters: { key: typeof this.currentFilter; label: string }[] = [
            { key: 'all', label: 'All' },
            { key: 'reading', label: 'Reading' },
            { key: 'completed', label: 'Completed' },
            { key: 'not-started', label: 'Not Started' },
            { key: 'wishlist', label: 'Wishlist' }
        ];

        // Grid / Spine view toggle
        const viewToggle = crownMolding.createDiv({ cls: 'library-view-toggle' });
        const gridBtn = viewToggle.createEl('button', {
            cls: `view-toggle-btn ${this.viewMode === 'grid' ? 'active' : ''}`,
            title: 'Grid View',
        });
        gridBtn.innerHTML =
            '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="3" width="7" height="7"/><rect x="14" y="3" width="7" height="7"/><rect x="3" y="14" width="7" height="7"/><rect x="14" y="14" width="7" height="7"/></svg>';
        gridBtn.addEventListener('click', () => {
            this.viewMode = 'grid';
            this.poppedBookId = null;
            this.render();
        });
        const spineBtn = viewToggle.createEl('button', {
            cls: `view-toggle-btn ${this.viewMode === 'spine' ? 'active' : ''}`,
            title: 'Spine View',
        });
        spineBtn.innerHTML =
            '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="3" width="4" height="18"/><rect x="10" y="3" width="4" height="18"/><rect x="17" y="3" width="4" height="18"/></svg>';
        spineBtn.addEventListener('click', () => {
            this.viewMode = 'spine';
            this.render();
        });

        // Add Book Button (Right aligned)
        const addBtn = viewToggle.createEl('button', {
            text: '+',
            cls: 'library-add-btn',
            title: 'Add to Wishlist'
        });
        addBtn.addEventListener('click', () => {
            new AddBookModal(this.app, this.plugin).open();
            // We might want to refresh the library after adding?
            // But the modal stays open. When AddBookModal closes or adds, we don't know easily.
            // We can refresh on tab switch.
        });

        filters.forEach(filter => {
            const count = this.countFor(filter.key);
            const tab = filterTabs.createEl('button', {
                text: count !== null ? `${filter.label} ${count}` : filter.label,
                cls: `filter-tab ${this.currentFilter === filter.key ? 'active' : ''}`
            });
            tab.addEventListener('click', async () => {
                this.currentFilter = filter.key;
                if (filter.key === 'wishlist') {
                    // Refresh wishlist to ensure we see newly added books
                    this.wishlistBooks = await this.plugin.tracker.getWishlistAsBooks();
                }
                this.applyFilters();
                this.render();
            });
        });

        // Bookshelf container (replaces grid)
        const bookshelf = contentEl.createDiv({ cls: 'library-bookshelf' });
        this.renderBooks(bookshelf);

        this.addStyles();
    }

    private countFor(key: typeof this.currentFilter): number | null {
        switch (key) {
            case 'all':
                return this.books.length;
            case 'reading':
                return this.books.filter(b => bookProgress(b) > 0 && !isCompleted(b)).length;
            case 'completed':
                return this.books.filter(b => isCompleted(b)).length;
            case 'not-started':
                return this.books.filter(b => bookProgress(b) === 0 && !isCompleted(b)).length;
            case 'wishlist':
                return this.wishlistBooks.length;
        }
    }

    private applyFilters() {
        let filtered: PocketbookCloudBook[] = [];

        if (this.currentFilter === 'wishlist') {
            filtered = [...this.wishlistBooks];
        } else {
            filtered = [...this.books];
        }

        // Apply status filter
        if (this.currentFilter !== 'all') {
            filtered = filtered.filter(book => {
                const progress = bookProgress(book);
                switch (this.currentFilter) {
                    case 'reading':
                        return progress > 0 && !isCompleted(book);
                    case 'completed':
                        return isCompleted(book);
                    case 'not-started':
                        return progress === 0 && !isCompleted(book);
                    default:
                        return true;
                }
            });
        }

        // Apply search filter
        if (this.searchQuery.trim()) {
            const query = this.searchQuery.toLowerCase();
            filtered = filtered.filter(book => {
                const title = book.metadata?.title?.toLowerCase() || '';
                // Authors can be string or array
                const rawAuthors = book.metadata?.authors;
                const author = Array.isArray(rawAuthors)
                    ? rawAuthors[0]?.toLowerCase() || ''
                    : (rawAuthors?.toLowerCase() || '');
                return title.includes(query) || author.includes(query);
            });
        }

        const byText = (a: string, b: string) => a.localeCompare(b, undefined, { sensitivity: 'base', numeric: true });
        switch (this.sortBy) {
            case 'title':
                filtered.sort((a, b) => byText(bookTitle(a), bookTitle(b)));
                break;
            case 'author':
                filtered.sort((a, b) => byText(firstAuthor(a), firstAuthor(b)) || byText(bookTitle(a), bookTitle(b)));
                break;
            case 'progress':
                filtered.sort((a, b) => bookProgress(b) - bookProgress(a));
                break;
            default: {
                const t = (b: PocketbookCloudBook) => Date.parse(b.mtime || '') || new Date(b.created_at || 0).getTime() || 0;
                filtered.sort((a, b) => t(b) - t(a));
            }
        }

        this.filteredBooks = filtered;
    }

    private async renderBooks(bookshelf: HTMLElement) {
        bookshelf.empty();
        bookshelf.removeClass('grid-view', 'spine-view');
        bookshelf.addClass(this.viewMode === 'spine' ? 'spine-view' : 'grid-view');

        if (this.filteredBooks.length === 0) {
            const emptyShelf = bookshelf.createDiv({ cls: 'library-shelf-row empty-shelf' });
            emptyShelf.createEl('p', { text: 'No books found', cls: 'library-empty' });
            return;
        }

        if (this.viewMode === 'spine') {
            await this.renderSpineBooks(bookshelf);
        } else {
            await this.renderGridBooks(bookshelf);
        }
    }

    private async renderGridBooks(bookshelf: HTMLElement) {
        // Fetch all page counts for efficient lookup
        const pageCounts = await this.plugin.tracker.getDatabase().getAllBookPageCounts();

        // Calculate books per row dynamically based on window width
        const BOOKS_PER_ROW = this.calculateBooksPerRow();
        this.lastRowSize = BOOKS_PER_ROW;

        const chunks: PocketbookCloudBook[][] = [];
        for (let i = 0; i < this.filteredBooks.length; i += BOOKS_PER_ROW) {
            chunks.push(this.filteredBooks.slice(i, i + BOOKS_PER_ROW));
        }

        // Render each shelf row
        chunks.forEach(rowBooks => {
            const shelfRow = bookshelf.createDiv({ cls: 'library-shelf-row' });
            const booksContainer = shelfRow.createDiv({ cls: 'library-shelf-books' });

            rowBooks.forEach(book => {
                const card = booksContainer.createDiv({ cls: 'library-book-card' });
                card.addEventListener('click', () => {
                    new BookDetailModal(this.app, this.plugin, book).open();
                });

                // Cover
                const coverContainer = card.createDiv({ cls: 'library-cover' });
                if (book.read_status === 'wishlist') {
                    // wishlist covers are Goodreads images - no need to store them
                    const coverUrl = book.metadata?.cover?.[0]?.path;
                    if (coverUrl) {
                        const img = coverContainer.createEl('img', { attr: { src: coverUrl, alt: bookTitle(book), loading: 'lazy' } });
                        img.onerror = () => {
                            img.remove();
                            coverContainer.createEl('span', { text: '📖', cls: 'cover-placeholder-icon' });
                        };
                    } else {
                        coverContainer.createEl('span', { text: '📖', cls: 'cover-placeholder-icon' });
                    }
                } else {
                    this.plugin.covers.render(coverContainer, book.title, book.metadata?.cover?.[0]?.path, { cls: '' });
                }

                // 3D Book pages (stacked behind cover)
                for (let i = 1; i <= 5; i++) {
                    card.createDiv({ cls: `library-book-page page-${i}` });
                }
                // Back cover
                card.createDiv({ cls: 'library-book-back' });

                // Progress indicator
                const progress = bookProgress(book);
                if (progress > 0 || isCompleted(book)) {
                    const progressBadge = card.createDiv({ cls: 'library-progress-badge' });
                    progressBadge.setText(isCompleted(book) ? '✓' : `${progress}%`);
                    if (isCompleted(book)) progressBadge.addClass('completed');
                }
                card.setAttr('tabindex', '0');
                card.setAttr('role', 'button');
                card.addEventListener('keydown', e => {
                    if (e.key === 'Enter') new BookDetailModal(this.app, this.plugin, book).open();
                });

                // For books at 0% progress, show "Set Pages" button
                // Also update it if we already have a page count saved
                const savedPages = pageCounts[book.fast_hash];
                // Only show Set Pages for books in library (not wishlist)
                if (book.read_status !== 'wishlist' && (progress === 0 || savedPages)) {
                    const setPagesBtn = card.createEl('button', { cls: 'library-set-pages-btn' });

                    if (savedPages) {
                        setPagesBtn.setText(`📄 ${savedPages}p`);
                        setPagesBtn.addClass('has-pages');
                    } else {
                        setPagesBtn.setText('📄 Set Pages');
                    }

                    setPagesBtn.addEventListener('click', async (e) => {
                        e.preventDefault();
                        e.stopPropagation(); // Don't open book detail modal
                        e.stopImmediatePropagation();

                        const currentPageCount = await this.plugin.tracker.getDatabase().getBookPageCount(book.fast_hash);
                        const bookTitle = book.metadata?.title || book.title;

                        new PageCountModal(
                            this.app,
                            bookTitle,
                            currentPageCount?.toString() || '',
                            async (newPageCount) => {
                                if (newPageCount && newPageCount > 0) {
                                    await this.plugin.tracker.getDatabase().setBookPageCount(book.fast_hash, newPageCount);

                                    // Update button to show page count
                                    setPagesBtn.setText(`📄 ${newPageCount}p`);
                                    setPagesBtn.addClass('has-pages');
                                    new Notice(`Set ${bookTitle} to ${newPageCount} pages`);
                                }
                            }
                        ).open();
                    });
                }

                // Calculate and set dynamic book thickness
                // User requested that we ONLY use dynamic size if the user has manually set the pages.
                // If savedPages is undefined/0, we use a fixed default size (350 pages equivalent)
                // so all unset books look uniform until interacted with.
                const estimatedPages = savedPages ? savedPages : 350;
                const thickness = this.calculateBookThickness(estimatedPages);
                card.style.setProperty('--book-thickness', thickness);

                // Book title tooltip (since we're removing the visible text)
                card.setAttribute('title', `${book.metadata?.title || 'Unknown Title'} (${estimatedPages} p)`);
            });

            // Add the shelf surface (the wooden edge)
            shelfRow.createDiv({ cls: 'library-shelf-surface' });
        });
    }

    private async renderSpineBooks(bookshelf: HTMLElement) {
        const pageCounts = await this.plugin.tracker.getDatabase().getAllBookPageCounts();
        const SPINES_PER_ROW = this.calculateSpineBooksPerRow();
        this.lastRowSize = SPINES_PER_ROW;

        if (this.spineDismissHandler) {
            this.contentEl.removeEventListener('click', this.spineDismissHandler);
        }
        this.spineDismissHandler = (e: MouseEvent) => {
            const target = e.target as HTMLElement;
            if (!target.closest('.library-spine-book') && !target.closest('.library-spine-popout')) {
                this.dismissPoppedBook(bookshelf);
            }
        };
        this.contentEl.addEventListener('click', this.spineDismissHandler);

        const chunks: PocketbookCloudBook[][] = [];
        for (let i = 0; i < this.filteredBooks.length; i += SPINES_PER_ROW) {
            chunks.push(this.filteredBooks.slice(i, i + SPINES_PER_ROW));
        }

        chunks.forEach(rowBooks => {
            const shelfRow = bookshelf.createDiv({ cls: 'library-shelf-row spine-shelf-row' });
            const booksContainer = shelfRow.createDiv({ cls: 'spine-books-container' });

            rowBooks.forEach(book => this.buildSpine(booksContainer, book, pageCounts[book.fast_hash], bookshelf));

            shelfRow.createDiv({ cls: 'library-shelf-surface' });
        });
    }

    private firstAuthor(book: PocketbookCloudBook): string {
        const rawAuthors: unknown = book.metadata?.authors;
        return Array.isArray(rawAuthors) ? rawAuthors[0] || '' : (rawAuthors as string) || '';
    }

    /**
     * A realistic spine generated from the book's own cover:
     *  - "cover":   paperback - the cover's left edge continues around the spine (like real books)
     *  - "cloth":   cloth hardcover in the cover's main colour, gilt rules, foil title, headband
     *  - "leather": leather binding with raised bands and a coloured title label
     * Size comes from the page count (thickness) and the binding (height).
     */
    private buildSpine(container: HTMLElement, book: PocketbookCloudBook, pages: number | undefined, bookshelf: HTMLElement) {
        const bookId = book.fast_hash || book.id;
        const hash = this.hashToNumber(bookId);
        const progress = bookProgress(book);
        const completed = isCompleted(book);
        const title = bookTitle(book);
        const author = this.normalizeAuthor(this.firstAuthor(book));
        const surname = author.split(' ').filter(Boolean).pop() || '';

        const preference = this.plugin.settings.spineStyle || 'mixed';
        let style: 'cover' | 'cloth' | 'leather' =
            preference !== 'mixed' ? preference : hash % 10 < 5 ? 'cover' : hash % 10 < 8 ? 'cloth' : 'leather';

        const width = this.calculateSpineWidthPx(pages);
        const heights = { cover: [150, 18], cloth: [170, 16], leather: [178, 14] } as const;
        const height = () => heights[style][0] + ((hash >> 3) % heights[style][1]);

        const wrapper = container.createDiv({ cls: 'spine-book-wrapper' });
        wrapper.dataset.bookId = bookId;
        wrapper.style.setProperty('--spine-width', `${width}px`);
        wrapper.style.setProperty('--spine-height', `${height()}px`);

        const spine = wrapper.createDiv({
            cls: `library-spine-book pb-spine${completed ? ' spine-completed' : ''}${this.poppedBookId === bookId ? ' popped' : ''}`,
        });
        spine.createDiv({ cls: 'spine-top-edge' });
        const face = spine.createDiv({ cls: 'spine-face pb-spine-face' });
        face.style.setProperty('--base', this.fallbackSpineColor(bookId));
        face.style.setProperty('--accent', '#8b1e1e');
        face.style.setProperty('--title-size', `${Math.max(9, Math.min(15, Math.round(width * 0.34)))}px`);
        if (width >= 46) face.addClass('is-wide');
        if (width < 32) face.addClass('is-narrow');

        const draw = () => {
            face.empty();
            face.removeClass('pb-style-cover', 'pb-style-cloth', 'pb-style-leather');
            face.addClass(`pb-style-${style}`);
            face.createDiv({ cls: 'pb-spine-surface' });

            if (style === 'cloth') {
                face.createDiv({ cls: 'pb-spine-rule is-top' });
                face.createDiv({ cls: 'pb-spine-rule is-bottom' });
            } else if (style === 'leather') {
                for (let i = 0; i < 4; i++) face.createDiv({ cls: `pb-spine-rib rib-${i}` });
            }

            const content = face.createDiv({ cls: 'pb-spine-content' });
            if (style !== 'leather' && surname && width >= 30) content.createDiv({ cls: 'pb-spine-author', text: style === 'cover' ? surname.toUpperCase() : surname });
            const titleHost = style === 'leather' ? content.createDiv({ cls: 'pb-spine-label' }) : content.createDiv({ cls: 'pb-spine-title-wrap' });
            titleHost.createDiv({ cls: 'pb-spine-title', text: title });
            if (style === 'leather' && surname && width >= 30) content.createDiv({ cls: 'pb-spine-author', text: surname });

            const foot = content.createDiv({ cls: 'pb-spine-foot' });
            if (completed) foot.createDiv({ cls: 'pb-spine-emblem is-finished', attr: { 'aria-label': 'Finished' } });
            else foot.createDiv({ cls: 'pb-spine-emblem', text: this.publisherMark(book) });

            face.createDiv({ cls: 'pb-spine-light' });
            window.requestAnimationFrame(() => this.fitSpineTitle(face));
        };
        draw();

        // Ribbon bookmark peeking out of the top for books in progress
        if (progress > 0 && !completed) {
            const ribbon = spine.createDiv({ cls: 'pb-spine-ribbon', attr: { 'aria-hidden': 'true' } });
            ribbon.style.setProperty('--ribbon-length', `${10 + Math.round(progress * 0.12)}px`);
        }

        const pct = completed ? 'finished' : progress > 0 ? `${progress}% read` : 'not started';
        spine.setAttribute('aria-label', `${title}${author ? ' by ' + author : ''} · ${pct}`);
        spine.setAttribute('title', `${title}${author ? ' - ' + author : ''} (${pct})`);
        spine.setAttribute('role', 'button');
        spine.setAttribute('tabindex', '0');
        spine.addEventListener('click', e => {
            e.stopPropagation();
            this.handleSpineClick(book, bookId, bookshelf);
        });
        spine.addEventListener('keydown', e => {
            if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                this.handleSpineClick(book, bookId, bookshelf);
            }
        });

        // Paint with the real cover once it is analysed (wishlist covers stay in memory, not in the vault)
        const coverUrl = book.metadata?.cover?.[0]?.path;
        const artJob =
            book.read_status === 'wishlist'
                ? coverUrl
                    ? this.plugin.covers.spineArtFromUrl(coverUrl)
                    : Promise.resolve(null)
                : this.plugin.covers.spineArt(book.title, coverUrl);
        artJob.then(art => {
            if (!art || !face.isConnected) return;
            face.style.setProperty('--art', `url("${art.strip}")`);
            face.style.setProperty('--edge', art.edge);
            face.style.setProperty('--base', art.base);
            face.style.setProperty('--accent', art.accent);
            face.toggleClass('is-light', style === 'cover' ? art.light : art.baseLight);
            face.toggleClass('is-busy', art.busy);
            spine.style.setProperty('--ribbon', art.accent);
        });
    }

    /**
     * Fit the title onto the spine like a typesetter would: shrink the type,
     * then (on thicker books) set it on two lines, and only then truncate.
     */
    private fitSpineTitle(face: HTMLElement) {
        const spineWidth = face.clientWidth;
        const title = face.querySelector('.pb-spine-title') as HTMLElement | null;
        if (title?.isConnected) {
            const label = title.closest('.pb-spine-label') as HTMLElement | null;
            const maxWidth = label ? label.clientWidth - 4 : spineWidth - 8;
            this.fitVerticalText(title, 8, spineWidth >= 34, maxWidth);
        }
        const author = face.querySelector('.pb-spine-author') as HTMLElement | null;
        // the author line is limited by its own CSS box (34% of the spine, or the slot between leather bands)
        if (author?.isConnected) this.fitVerticalText(author, 6.5, false, spineWidth - 6, author.clientHeight);
    }

    /**
     * Fit vertical (rotated) text into its parent. Browsers do not report overflow reliably for
     * vertical writing modes, so this compares the text's natural length with the space available.
     */
    private fitVerticalText(el: HTMLElement, min: number, allowWrap: boolean, maxWidth: number, ownBox?: number) {
        const parent = el.parentElement;
        if (!parent) return;
        const cs = getComputedStyle(parent);
        const availH = ownBox ?? parent.clientHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom);
        const availW = maxWidth;
        if (availH <= 0 || availW <= 0) return;

        let wrapped = false;
        const natural = () => {
            // vertical text in a horizontal container is sized to the space it is given;
            // max-content gives its true length (in wrap mode the height is fixed on purpose)
            const prevMax = el.style.maxHeight;
            const prevH = el.style.height;
            el.style.maxHeight = 'none';
            if (!wrapped) el.style.height = 'max-content';
            const h = el.offsetHeight;
            const w = el.offsetWidth;
            el.style.maxHeight = prevMax;
            el.style.height = prevH;
            return { h, w };
        };
        const fits = () => {
            const n = natural();
            return n.h <= availH - 2 && n.w <= availW;
        };
        let size = parseFloat(getComputedStyle(el).fontSize) || 12;
        const shrinkTo = (floor: number) => {
            while (!fits() && size > floor) {
                size -= 0.5;
                el.style.fontSize = `${size}px`;
            }
        };

        el.style.whiteSpace = 'nowrap';
        el.style.height = '';
        shrinkTo(Math.max(min, 10)); // keep single-line titles legible first
        if (!fits() && allowWrap) {
            // two lines: give the text the full height, let it wrap into a second column
            el.style.whiteSpace = 'normal';
            el.style.height = `${availH - 2}px`;
            wrapped = true;
            shrinkTo(min);
            if (!fits()) {
                wrapped = false;
                el.style.whiteSpace = 'nowrap';
                el.style.height = '';
            }
        }
        shrinkTo(min);
    }

    /** "King,Stephen" / "Stephen, King" -> "Stephen King" */
    private normalizeAuthor(author: string): string {
        const a = author.trim();
        const noSpace = /^([^,\s]+),([^,\s].*)$/.exec(a); // Calibre style "Last,First"
        if (noSpace) return `${noSpace[2].trim()} ${noSpace[1]}`;
        return a.replace(/\s*,\s*/g, ' ').replace(/\s+/g, ' ');
    }

    /** Small publisher-style mark at the foot of the spine. */
    private publisherMark(book: PocketbookCloudBook): string {
        const publisher: string = (book.metadata as any)?.publisher || '';
        const letter = publisher.replace(/[^\p{L}]/gu, '').charAt(0).toUpperCase();
        return letter || '❦';
    }

    private handleSpineClick(book: PocketbookCloudBook, bookId: string, bookshelf: HTMLElement) {
        if (this.poppedBookId === bookId) {
            new BookDetailModal(this.app, this.plugin, book).open();
            this.dismissPoppedBook(bookshelf);
            return;
        }
        this.dismissPoppedBook(bookshelf);
        this.poppedBookId = bookId;
        const wrapperEl = bookshelf.querySelector(`.spine-book-wrapper[data-book-id="${CSS.escape(bookId)}"]`);
        if (wrapperEl) {
            wrapperEl.querySelector('.library-spine-book')?.addClass('popped');
            wrapperEl.addClass('popped');
        }
        this.renderSpinePopout(book, bookshelf);
    }

    private renderSpinePopout(book: PocketbookCloudBook, bookshelf: HTMLElement) {
        this.contentEl.querySelector('.spine-popout-overlay')?.remove();

        const overlay = this.contentEl.createDiv({ cls: 'spine-popout-overlay' });
        const backdrop = overlay.createDiv({ cls: 'spine-popout-backdrop' });
        backdrop.addEventListener('click', e => {
            e.stopPropagation();
            this.dismissPoppedBook(bookshelf);
        });

        const card = overlay.createDiv({ cls: 'spine-popout-card' });
        const coverContainer = card.createDiv({ cls: 'spine-popout-cover' });
        if (book.read_status === 'wishlist' && book.metadata?.cover?.[0]?.path) {
            coverContainer.createEl('img', { attr: { src: book.metadata.cover[0].path, alt: bookTitle(book) } });
        } else {
            this.plugin.covers.render(coverContainer, book.title, book.metadata?.cover?.[0]?.path, { cls: '' });
        }

        const info = card.createDiv({ cls: 'spine-popout-info' });
        info.createEl('div', { text: book.metadata?.title || book.title || 'Unknown', cls: 'spine-popout-title' });
        const author = this.firstAuthor(book);
        if (author) info.createEl('div', { text: author, cls: 'spine-popout-author' });
        const progress = bookProgress(book);
        if (isCompleted(book)) info.createEl('div', { text: 'Finished ✓', cls: 'spine-popout-progress' });
        else if (progress > 0) info.createEl('div', { text: `${progress}% read`, cls: 'spine-popout-progress' });

        const openDetails = (e: MouseEvent) => {
            e.stopPropagation();
            new BookDetailModal(this.app, this.plugin, book).open();
            this.dismissPoppedBook(bookshelf);
        };
        card.createEl('button', { text: 'Open Book Details', cls: 'spine-popout-open-btn' }).addEventListener('click', openDetails);
        coverContainer.addEventListener('click', openDetails);
    }

    private dismissPoppedBook(bookshelf: HTMLElement) {
        if (!this.poppedBookId) return;
        this.poppedBookId = null;
        bookshelf.querySelectorAll('.spine-book-wrapper.popped').forEach(wrapper => {
            wrapper.removeClass('popped');
            wrapper.querySelector('.library-spine-book')?.removeClass('popped');
        });
        const overlay = this.contentEl.querySelector('.spine-popout-overlay');
        if (overlay) {
            overlay.addClass('dismissing');
            setTimeout(() => overlay.remove(), 300);
        }
    }

    private fallbackSpineColor(bookId: string): string {
        const colors = LibraryModal.FALLBACK_SPINE_COLORS;
        return colors[this.hashToNumber(bookId) % colors.length];
    }

    private async getSpineColor(book: PocketbookCloudBook): Promise<string> {
        const bookId = book.fast_hash || book.id;
        const cached = this.spineColorCache.get(bookId);
        if (cached) return cached;
        if (book.read_status === 'wishlist') return this.fallbackSpineColor(bookId);
        const color = (await this.plugin.covers.spineColor(book.title, book.metadata?.cover?.[0]?.path)) || this.fallbackSpineColor(bookId);
        this.spineColorCache.set(bookId, color);
        return color;
    }

    private calculateSpineBooksPerRow(): number {
        const width = window.innerWidth;
        if (width < 600) return 6;
        if (width < 900) return 10;
        return 14;
    }

    private calculateSpineWidthPx(pages?: number): number {
        if (!pages) return 38;
        const clamped = Math.max(80, Math.min(pages, 1200));
        return Math.round(26 + ((clamped - 80) / (1200 - 80)) * 40);
    }

    private hashToNumber(str: string): number {
        let hash = 0;
        for (let i = 0; i < str.length; i++) {
            hash = (hash << 5) - hash + str.charCodeAt(i);
            hash = hash & hash;
        }
        return Math.abs(hash);
    }

    private calculateBooksPerRow(): number {
        const width = window.innerWidth;
        if (width < 600) {
            return 2; // Mobile phones
        } else if (width < 900) {
            return 3; // Tablets / Small modals
        } else {
            return 4; // Desktop
        }
    }

    private addStyles() {
        // Styles are now defined in styles.css
        // This function is kept for backwards compatibility but does nothing
    }

    /**
     * Calculate book thickness based on page count.
     * Maps 200-1200 pages to a pixel range (e.g. 20px - 60px)
     */
    private calculateBookThickness(pageCount: number): string {
        const minPages = 50;
        const maxPages = 1200;
        const minThickness = 12; // px
        const midThickness = 40; // px at 350 pages
        const maxThickness = 100; // px

        let thickness: number;
        // Clamp page count
        const pages = Math.max(minPages, Math.min(pageCount, maxPages));

        if (pages <= 350) {
            // Steeper curve for common book sizes (50-350 pages)
            // Maps 50->12px, 350->40px
            thickness = minThickness + ((pages - minPages) / (350 - minPages)) * (midThickness - minThickness);
        } else {
            // Flatter curve for larger books (350-1200 pages)
            // Maps 350->40px, 1200->100px
            thickness = midThickness + ((pages - 350) / (maxPages - 350)) * (maxThickness - midThickness);
        }

        return `${Math.round(thickness)}px`;
    }


    onClose() {
        const { contentEl } = this;
        // Clean up event listener
        if (this.resizeHandler) {
            window.removeEventListener('resize', this.resizeHandler);
        }
        if (this.spineDismissHandler) {
            contentEl.removeEventListener('click', this.spineDismissHandler);
            this.spineDismissHandler = null;
        }
        this.spineColorCache.clear();
        contentEl.empty();
    }
}
