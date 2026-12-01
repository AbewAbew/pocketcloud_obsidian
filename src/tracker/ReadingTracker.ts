import { App, Notice, TFile } from 'obsidian';
import PocketbookCloudHighlightsImporterPlugin from '../main';
import { ReadingDatabase, ReadingActivity } from './ReadingDatabase';
import { ReadingStats, DashboardStats, BookWithProgress } from './ReadingStats';
import { PocketbookCloudBook } from '../apiclient';
import { WishlistManager, WishlistBook } from './WishlistManager';
import { bookProgress, authorString, sanitizeFileName } from '../utils/books';
import { normalizePath } from 'obsidian';

/**
 * Core tracking logic that integrates with the sync process
 */
export class ReadingTracker {
    private database: ReadingDatabase;
    private stats: ReadingStats;
    private wishlistManager: WishlistManager;
    private cachedBooks: PocketbookCloudBook[] = [];

    constructor(
        private app: App,
        private plugin: PocketbookCloudHighlightsImporterPlugin
    ) {
        this.database = new ReadingDatabase(app, plugin);
        this.stats = new ReadingStats(
            this.database,
            () => plugin.settings.estimatedPagesPerBook || 300
        );
        this.wishlistManager = new WishlistManager(app, plugin);
    }

    /**
     * Initialize the tracker (load data and start file watcher)
     */
    async initialize(): Promise<void> {
        await this.database.load();
        this.database.startFileWatcher(); // Watch for external changes (e.g., from Remotely Save)
        await this.loadLibraryCache();
    }

    private get libraryCachePath(): string {
        return normalizePath(`${this.plugin.settings.cacheFolder || 'PocketbookCache'}/library.json`);
    }

    /** The last known book list, so the dashboard can render instantly (and offline) after a restart. */
    private async loadLibraryCache(): Promise<void> {
        try {
            const adapter = this.app.vault.adapter;
            if (await adapter.exists(this.libraryCachePath)) {
                const parsed = JSON.parse(await adapter.read(this.libraryCachePath));
                if (Array.isArray(parsed?.books)) this.cachedBooks = parsed.books;
            }
        } catch (e) {
            console.warn('[ReadingTracker] Could not read library cache:', e);
        }
    }

    private async saveLibraryCache(): Promise<void> {
        try {
            const adapter = this.app.vault.adapter;
            const folder = normalizePath(this.plugin.settings.cacheFolder || 'PocketbookCache');
            if (!(await adapter.exists(folder))) await this.app.vault.createFolder(folder);
            await adapter.write(this.libraryCachePath, JSON.stringify({ savedAt: new Date().toISOString(), books: this.cachedBooks }));
        } catch (e) {
            console.warn('[ReadingTracker] Could not write library cache:', e);
        }
    }

    /** Store a fresh book list from the API (also used when tracking is disabled). */
    async setLibrary(books: PocketbookCloudBook[]): Promise<void> {
        this.cachedBooks = books;
        await this.saveLibraryCache();
    }

    /**
     * Clean up resources (stop file watcher)
     */
    destroy(): void {
        this.database.stopFileWatcher();
    }

    /**
     * Called after API fetch to record progress snapshots
     */
    async onSync(books: PocketbookCloudBook[]): Promise<void> {
        if (!this.plugin.settings.enableTracking) {
            return;
        }

        console.log('[ReadingTracker] Processing sync with', books.length, 'books');

        // Cache books for dashboard use
        await this.setLibrary(books);

        const activities: ReadingActivity[] = [];

        for (const book of books) {
            try {
                // Use mtime from book as the timestamp of the activity if available
                const occurredAt = book.mtime;

                const activity = await this.database.addSnapshot({
                    fast_hash: book.fast_hash,
                    title: book.title,
                    metadata: book.metadata,
                    read_percent: (book as any).read_percent,
                    percent: (book as any).percent,
                    read_status: book.read_status,
                }, occurredAt); // Pass occurredAt here

                if (activity) {
                    activities.push(activity);
                }
            } catch (e) {
                console.error('[ReadingTracker] Error recording snapshot for', book.title, e);
            }
        }

        // Streaks are recomputed from the full reading history
        await this.database.updateStreaks();

        // Update last sync timestamp
        await this.database.updateLastSync();

        // Save all changes
        await this.database.save();

        // Show notification for significant activities
        this.notifyActivities(activities);

        console.log('[ReadingTracker] Sync complete. Activities:', activities.length);
    }

    /**
     * Show notifications for reading activities
     */
    private async notifyActivities(activities: ReadingActivity[]): Promise<void> {
        // A brand-new install "starts" every book at once - don't celebrate that.
        if (activities.length > 0 && activities.every(a => a.type === 'started')) return;
        const finished = activities.filter(a => a.type === 'finished');
        const progress = activities.filter(a => a.type === 'progress');

        if (finished.length > 0) {
            const more = finished.length > 1 ? ` and ${finished.length - 1} more` : '';
            new Notice(`🎉 Congratulations! You finished "${finished[0].title}"${more}!`, 8000);
        }

        if (progress.length > 0) {
            // Calculate pages using actual page counts when available
            const bookPageCounts = await this.database.getAllBookPageCounts();
            const defaultPages = this.plugin.settings.estimatedPagesPerBook || 300;

            let totalEstimatedPages = 0;
            for (const activity of progress) {
                const pageCount = bookPageCounts[activity.bookId] || defaultPages;
                totalEstimatedPages += Math.round(((activity.progressDelta || 0) / 100) * pageCount);
            }

            if (totalEstimatedPages > 0) {
                new Notice(`📚 You read ~${totalEstimatedPages} pages since last sync!`);
            }
        }
    }

    /**
     * Get dashboard statistics
     */
    async getDashboardStats(): Promise<DashboardStats> {
        return this.stats.getDashboardStats(this.cachedBooks);
    }

    /**
     * Get currently reading books with progress
     */
    async getCurrentlyReading(): Promise<BookWithProgress[]> {
        return this.stats.getCurrentlyReadingWithProgress(this.cachedBooks);
    }

    /**
     * Get recent activity feed for display
     */
    async getRecentActivityFeed(limit: number = 10): Promise<string[]> {
        return this.stats.getRecentActivityFeed(limit);
    }

    /**
     * Get today's reading summary
     */
    async getTodaySummary(): Promise<string> {
        return this.stats.getTodaySummary();
    }

    /**
     * Get status bar text for streak display
     */
    async getStatusBarText(): Promise<string> {
        const streaks = await this.database.getStreaks();
        const todayActivity = await this.database.getTodayActivity();

        if (streaks.current > 0) {
            const todayRead = todayActivity.length > 0 ? '✓' : '○';
            return `📚 ${streaks.current} day streak ${todayRead}`;
        }

        return todayActivity.length > 0 ? '📚 Read today ✓' : '📚 Start reading!';
    }

    /**
     * Check if streak is at risk (hasn't read today and it's getting late)
     */
    async isStreakAtRisk(): Promise<boolean> {
        const streaks = await this.database.getStreaks();
        const todayActivity = await this.database.getTodayActivity();

        if (streaks.current === 0) return false;
        if (todayActivity.length > 0) return false;

        // Streak is at risk if it's after 8 PM and haven't read today
        const hour = new Date().getHours();
        return hour >= 20;
    }

    /**
     * Get the last sync timestamp
     */
    async getLastSync(): Promise<string> {
        return this.database.getLastSync();
    }

    /**
     * Get estimated pages read today
     */
    async getEstimatedPagesToday(): Promise<number> {
        return this.stats.getEstimatedPagesToday();
    }

    /**
     * Get weekly statistics
     */
    async getWeeklyStats(): Promise<{
        daysRead: number;
        totalProgressPercent: number;
        estimatedPages: number;
        booksFinished: number;
    }> {
        return this.stats.getWeeklyStats();
    }

    /**
     * Get cover URL for a book by its ID (fast_hash)
     * Used as a fallback when local covers don't exist
     */
    getCoverUrlForBook(bookId: string): string | undefined {
        const book = this.cachedBooks.find(b => b.fast_hash === bookId);
        return book?.metadata?.cover?.[0]?.path;
    }

    /**
     * Get books from cache (for dashboard to use without re-fetching)
     */
    getCachedBooks(): PocketbookCloudBook[] {
        return this.cachedBooks;
    }

    /**
     * Set cached books (used when dashboard fetches fresh data)
     */
    setCachedBooks(books: PocketbookCloudBook[]): void {
        this.cachedBooks = books;
    }

    /**
     * Force refresh statistics (re-calculate from database)
     */
    async refresh(): Promise<void> {
        await this.database.load();
    }

    /**
     * Get the database instance (for advanced operations)
     */
    getDatabase(): ReadingDatabase {
        return this.database;
    }

    /**
     * Get the stats calculator instance
     */
    getStatsCalculator(): ReadingStats {
        return this.stats;
    }

    /**
     * Get the wishlist manager
     */
    getWishlistManager(): WishlistManager {
        return this.wishlistManager;
    }

    /**
     * Get wishlist items as PocketbookCloudBook objects for UI
     */
    async getWishlistAsBooks(): Promise<PocketbookCloudBook[]> {
        const wishlist = await this.wishlistManager.getWishlistBooks();
        return wishlist.map(wb => this.wishlistManager.toPocketbookBook(wb));
    }

    /**
     * Get completed books with their details
     */
    async getCompletedBooks(): Promise<BookWithProgress[]> {
        const completedBooks = this.stats.getBooksCompleted(this.cachedBooks);
        return this.enrichBooksWithCovers(completedBooks);
    }

    /**
     * Get currently reading books with covers
     */
    async getCurrentlyReadingWithCovers(): Promise<BookWithProgress[]> {
        // Most recently read first
        const lastRead = new Map<string, number>();
        for (const a of this.database.getAllActivities()) {
            lastRead.set(a.bookId, Math.max(lastRead.get(a.bookId) || 0, a.timestamp || Date.parse(a.date) || 0));
        }
        const readingBooks = [...this.stats.getBooksCurrentlyReading(this.cachedBooks)].sort((a, b) => {
            const ta = lastRead.get(a.fast_hash) || Date.parse(a.mtime || '') || 0;
            const tb = lastRead.get(b.fast_hash) || Date.parse(b.mtime || '') || 0;
            return tb - ta;
        });
        return this.enrichBooksWithCovers(readingBooks);
    }

    /** Estimated days to finish a book at the recent reading pace (null if no pace yet). */
    async getDaysToFinish(bookId: string, progress: number): Promise<number | null> {
        return this.stats.getEstimatedDaysToFinish(bookId, progress);
    }

    /**
     * Enrich books with local cover paths and page count info
     */
    private async enrichBooksWithCovers(books: PocketbookCloudBook[]): Promise<BookWithProgress[]> {
        const coversFolder = this.plugin.settings.covers_folder || 'Attachments';
        const bookPageCounts = await this.database.getAllBookPageCounts();

        return books.map(book => {
            const progress = bookProgress(book);
            const localCoverPath = normalizePath(`${coversFolder}/${sanitizeFileName(book.title)}.jpg`);

            // Check if local cover exists
            const coverFile = this.app.vault.getAbstractFileByPath(localCoverPath);

            // Get page count and calculate current page
            const pageCount = bookPageCounts[book.fast_hash];
            const currentPage = pageCount ? Math.round((progress / 100) * pageCount) : undefined;

            return {
                bookId: book.fast_hash,
                title: book.title,
                authors: authorString(book),
                progress,
                status: book.read_status,
                coverUrl: book.metadata?.cover?.[0]?.path,
                localCoverPath: coverFile ? localCoverPath : undefined,
                pageCount,
                currentPage,
            };
        });
    }

    /**
     * Get a random highlight from the imported notes.
     * Understands the plugin's %%begin-highlight%% blocks (any template) and plain [!quote] callouts.
     */
    async getRandomHighlight(): Promise<{ text: string; title: string; path: string } | null> {
        const importFolder = normalizePath(this.plugin.settings.import_folder || '/');
        const prefix = importFolder === '/' ? '' : importFolder + '/';
        const files = this.app.vault.getMarkdownFiles().filter(f => !prefix || f.path.startsWith(prefix));
        if (files.length === 0) return null;

        const shuffled = [...files].sort(() => Math.random() - 0.5).slice(0, 12);
        for (const file of shuffled) {
            const content = await this.app.vault.cachedRead(file);
            const candidates: string[] = [];

            const blockRegex = /%%begin-highlight-[^%]+%%([\s\S]*?)%%end-highlight-[^%]+%%/g;
            let m: RegExpExecArray | null;
            while ((m = blockRegex.exec(content)) !== null) {
                const quote = /> ?\[!quote\][^\n]*\n((?:>.*(?:\n|$))+)/.exec(m[1]);
                if (quote) candidates.push(quote[1]);
            }
            if (candidates.length === 0) {
                const callouts = content.match(/> ?\[!quote\][^\n]*\n((?:>.*(?:\n|$))+)/g) || [];
                candidates.push(...callouts.map(c => c.replace(/^> ?\[!quote\][^\n]*\n/, '')));
            }

            const cleaned = candidates
                .map(c => c.replace(/^> ?/gm, '').trim())
                .filter(t => t.length > 15 && t.length < 600);
            if (cleaned.length > 0) {
                const title = (this.app.metadataCache.getFileCache(file)?.frontmatter?.title as string) || file.basename;
                return { text: cleaned[Math.floor(Math.random() * cleaned.length)], title, path: file.path };
            }
        }
        return null;
    }

    /**
     * Get the covers folder from settings
     */
    getCoversFolder(): string {
        return this.plugin.settings.covers_folder || 'Attachments';
    }

    public async reconcileWishlist(ownedBooks: PocketbookCloudBook[]) {
        const wishlistManager = this.getWishlistManager();
        const wishlistItems = await wishlistManager.getWishlistBooks();
        const ownedTitles = new Set(ownedBooks.map(b => b.title.toLowerCase().trim()));

        for (const item of wishlistItems) {
            if (item.title && ownedTitles.has(item.title.toLowerCase().trim())) {
                console.log(`[Wishlist] Book '${item.title}' found in library. Removing from wishlist.`);
                await wishlistManager.removeFromWishlist(item.id, true);
            }
        }
    }
}
