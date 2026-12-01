import { App, TFile, EventRef, Notice } from 'obsidian';
import PocketbookCloudHighlightsImporterPlugin from '../main';
import { localDateString, addDays } from '../utils/dates';

/**
 * Represents a single snapshot of reading progress for a book
 */
export interface ReadingSnapshot {
    date: string;           // ISO date "2026-01-24"
    bookId: string;         // fast_hash from Pocketbook
    title: string;
    authors: string;
    progress: number;       // read_percent (0-100)
    status: string;         // read_status (reading, read, etc.)
    timestamp: number;      // Unix timestamp for precise ordering
}

/**
 * Activity entry for the activity feed
 */
export interface ReadingActivity {
    date: string;
    bookId: string;
    title: string;
    type: 'progress' | 'finished' | 'started';
    progressDelta?: number; // Percentage points gained
    newProgress?: number;
    timestamp?: number; // Unix timestamp for time display
}

/**
 * Streak tracking data
 */
export interface StreakData {
    current: number;
    longest: number;
    lastReadDate: string;   // ISO date of last reading activity
}

/**
 * Complete reading tracker data structure
 */
export interface ReadingData {
    version: number;        // Schema version for migrations
    snapshots: ReadingSnapshot[];
    activities: ReadingActivity[];
    streaks: StreakData;
    lastSync: string;       // ISO datetime
    bookPageCounts: Record<string, number>;  // bookId -> actual page count
}

const MAX_ACTIVITIES = 5000;

const DEFAULT_DATA: ReadingData = {
    version: 1,
    snapshots: [],
    activities: [],
    streaks: {
        current: 0,
        longest: 0,
        lastReadDate: '',
    },
    lastSync: '',
    bookPageCounts: {},
};

const DATA_FILE_NAME = 'reading-tracker-data.json';

/**
 * Local JSON-based storage for reading progress snapshots
 * Includes file-watching for external sync compatibility
 */
export class ReadingDatabase {
    private data: ReadingData = JSON.parse(JSON.stringify(DEFAULT_DATA));
    private loaded = false;

    // File watcher state
    private fileWatcherRef: EventRef | null = null;
    private lastWrittenContent: string | null = null; // used to recognise our own saves
    private reloadDebounceTimer: number | null = null;
    private saveChain: Promise<void> = Promise.resolve();

    constructor(
        private app: App,
        private plugin: PocketbookCloudHighlightsImporterPlugin
    ) { }

    /**
     * Start watching the data file for external changes (e.g., from Remotely Save)
     */
    startFileWatcher(): void {
        if (this.fileWatcherRef) return; // Already watching

        this.fileWatcherRef = this.app.vault.on('modify', (file) => {
            if (file.path !== DATA_FILE_NAME) return;

            // Debounce to handle rapid changes (e.g., during sync)
            if (this.reloadDebounceTimer) window.clearTimeout(this.reloadDebounceTimer);
            this.reloadDebounceTimer = window.setTimeout(async () => {
                if (!(file instanceof TFile)) return;
                const content = await this.app.vault.read(file);
                // Our own save (or no real change) - nothing to do.
                if (content === this.lastWrittenContent) return;
                if (content.trim() === JSON.stringify(this.data, null, 2).trim()) return;
                console.log('[ReadingTracker] External file change detected, reloading data...');
                await this.reloadFromDisk();
                new Notice('📚 Reading data synced from another device');
            }, 1000); // Wait 1 second for sync to complete
        });

        console.log('[ReadingTracker] File watcher started');
    }

    /**
     * Stop watching the data file
     */
    stopFileWatcher(): void {
        if (this.fileWatcherRef) {
            this.app.vault.offref(this.fileWatcherRef);
            this.fileWatcherRef = null;
        }
        if (this.reloadDebounceTimer) {
            window.clearTimeout(this.reloadDebounceTimer);
            this.reloadDebounceTimer = null;
        }
        console.log('[ReadingTracker] File watcher stopped');
    }

    /**
     * Reload data from disk (for external sync detection)
     */
    async reloadFromDisk(): Promise<void> {
        this.loaded = false; // Force reload
        await this.load();
        console.log('[ReadingTracker] Data reloaded from disk');
    }

    /**
     * Load data from the JSON file in vault root
     */
    async load(): Promise<void> {
        try {
            let content = '';
            const file = this.app.vault.getAbstractFileByPath(DATA_FILE_NAME);

            if (file instanceof TFile) {
                content = await this.app.vault.read(file);
            } else if (await this.app.vault.adapter.exists(DATA_FILE_NAME)) {
                console.log('[ReadingTracker] File not in cache, reading directly from adapter');
                content = await this.app.vault.adapter.read(DATA_FILE_NAME);
            }

            if (content) {
                const parsed = JSON.parse(content);
                // Deep merge or specific property merge to avoid reference issues
                this.lastWrittenContent = content;
                this.data = {
                    ...JSON.parse(JSON.stringify(DEFAULT_DATA)),
                    ...parsed,
                    // Ensure bookPageCounts is merged correctly if it exists in parsed, or new object if not
                    bookPageCounts: parsed.bookPageCounts || {}
                };
                console.log(`[ReadingTracker] Loaded data. Books with page counts: ${Object.keys(this.data.bookPageCounts).length}`);
            } else {
                // If we get here, neither cache nor adapter found the file
                throw new Error('No data found');
            }
            this.loaded = true;
        } catch (e) {
            console.log('[ReadingTracker] Load failed or no data, starting fresh:', e);
            this.data = JSON.parse(JSON.stringify(DEFAULT_DATA)); // Deep clone defaults
            this.loaded = true;
        }
    }

    /**
     * Save data to the JSON file
     */
    async save(): Promise<void> {
        // Serialise saves so two quick saves never interleave.
        this.saveChain = this.saveChain.then(() => this.writeNow(), () => this.writeNow());
        return this.saveChain;
    }

    private async writeNow(): Promise<void> {
        try {
            const content = JSON.stringify(this.data, null, 2);
            if (content === this.lastWrittenContent) return; // nothing changed
            this.lastWrittenContent = content;
            const file = this.app.vault.getAbstractFileByPath(DATA_FILE_NAME);

            if (file instanceof TFile) {
                await this.app.vault.modify(file, content);
            } else if (await this.app.vault.adapter.exists(DATA_FILE_NAME)) {
                await this.app.vault.adapter.write(DATA_FILE_NAME, content);
            } else {
                await this.app.vault.create(DATA_FILE_NAME, content);
            }
        } catch (e) {
            console.error('[ReadingTracker] Failed to save data:', e);
        }
    }

    /**
     * Ensure data is loaded before operations
     */
    private async ensureLoaded(): Promise<void> {
        if (!this.loaded) {
            await this.load();
        }
    }

    /**
     * Get the current date as ISO string (YYYY-MM-DD)
     */
    private getTodayDate(): string {
        return localDateString();
    }

    /**
     * Add or update a snapshot for a book
     */
    async addSnapshot(book: {
        fast_hash: string;
        title: string;
        metadata?: { authors?: string };
        read_percent?: number;
        percent?: string;
        read_status?: string;
    }, occurredAt?: string): Promise<ReadingActivity | null> {
        await this.ensureLoaded();

        // Use occurredAt date if provided, otherwise today
        const occurred = occurredAt ? new Date(occurredAt) : null;
        const validOccurred = occurred && !isNaN(occurred.getTime()) && occurred.getTime() <= Date.now() + 60000;
        const today = validOccurred ? localDateString(occurred!) : this.getTodayDate();
        const timestamp = validOccurred ? occurred!.getTime() : Date.now();

        const bookId = book.fast_hash;
        const progress = book.read_percent ?? parseFloat(book.percent || '0') ?? 0;
        const status = book.read_status || 'unknown';
        const rawAuthors: unknown = book.metadata?.authors;
        const authors = Array.isArray(rawAuthors) ? rawAuthors.join(', ') : ((rawAuthors as string) || '');

        // Find the most recent snapshot for this book
        const previousSnapshots = this.data.snapshots
            .filter(s => s.bookId === bookId)
            .sort((a, b) => b.timestamp - a.timestamp);

        const previousSnapshot = previousSnapshots[0];

        // Create new snapshot
        const newSnapshot: ReadingSnapshot = {
            date: today,
            bookId,
            title: book.title,
            authors,
            progress,
            status,
            timestamp: timestamp,
        };

        // Check if we already have a snapshot for this book on this date
        const todaySnapshotIndex = this.data.snapshots.findIndex(
            s => s.bookId === bookId && s.date === today
        );

        if (todaySnapshotIndex >= 0) {
            // Update existing snapshot for this date
            // Only update if new snapshot is "newer" or has more progress?
            // Actually, if we are processing a sync for "Yesterday", and we already have a snapshot for "Yesterday",
            // we should probably just take the latest data from the server for that day.
            this.data.snapshots[todaySnapshotIndex] = newSnapshot;
        } else {
            // Add new snapshot
            this.data.snapshots.push(newSnapshot);
        }

        // Determine activity type and create activity entry
        let activity: ReadingActivity | null = null;

        if (!previousSnapshot) {
            // First time seeing this book
            if (progress > 0) {
                activity = {
                    date: today,
                    bookId,
                    title: book.title,
                    type: 'started',
                    newProgress: progress,
                    timestamp: timestamp,
                };
            }
        } else if (progress > previousSnapshot.progress) {
            // Progress increased
            const delta = progress - previousSnapshot.progress;

            if (status === 'read' && previousSnapshot.status !== 'read') {
                // Book was finished
                activity = {
                    date: today,
                    bookId,
                    title: book.title,
                    type: 'finished',
                    progressDelta: delta,
                    newProgress: progress,
                    timestamp: timestamp,
                };
            } else {
                // Regular progress
                activity = {
                    date: today,
                    bookId,
                    title: book.title,
                    type: 'progress',
                    progressDelta: delta,
                    newProgress: progress,
                    timestamp: timestamp,
                };
            }
        } else if (progress === previousSnapshot.progress && todaySnapshotIndex === -1) {
            // Progress didn't change, but it's a new day/entry?
            // If progress is same as "latest known snapshot", no activity.
            // But we might still want to record a snapshot for "Today" just to have a record?
            // The code above already added the snapshot. So we just don't create an activity.
        }

        // Add activity if there was change
        if (activity) {
            // Always add new progress activities (don't accumulate - each sync is a separate log entry)
            // Only dedupe for 'started' and 'finished' types
            if (activity.type !== 'progress') {
                // Remove duplicate 'started' or 'finished' for same book today
                this.data.activities = this.data.activities.filter(
                    a => !(a.bookId === bookId && a.date === today && a.type === activity!.type)
                );
            }
            this.data.activities.push(activity);

            // Keep a long history (years of heatmap/calendar data) but bound the file size
            if (this.data.activities.length > MAX_ACTIVITIES) {
                this.data.activities = this.data.activities.slice(-MAX_ACTIVITIES);
            }
        }

        return activity;
    }

    /**
     * Get progress delta for a book since a specific date
     */
    async getProgressDelta(bookId: string, sinceDate: string): Promise<number> {
        await this.ensureLoaded();

        const relevantSnapshots = this.data.snapshots
            .filter(s => s.bookId === bookId && s.date >= sinceDate)
            .sort((a, b) => a.timestamp - b.timestamp);

        if (relevantSnapshots.length < 2) return 0;

        const first = relevantSnapshots[0];
        const last = relevantSnapshots[relevantSnapshots.length - 1];

        return last.progress - first.progress;
    }

    /**
     * Get all reading activity for today
     */
    async getTodayActivity(): Promise<ReadingActivity[]> {
        await this.ensureLoaded();
        const today = this.getTodayDate();
        return this.data.activities.filter(a => a.date === today);
    }

    /**
     * Get recent activities for the activity feed
     */
    async getRecentActivities(limit: number = 20): Promise<ReadingActivity[]> {
        await this.ensureLoaded();
        return [...this.data.activities]
            .sort((a, b) => {
                // Sort by timestamp if available, otherwise by date
                if (a.timestamp && b.timestamp) {
                    return b.timestamp - a.timestamp;
                }
                return b.date.localeCompare(a.date);
            })
            .slice(0, limit);
    }

    /**
     * Get all activities (for analytics)
     */
    getAllActivities(): ReadingActivity[] {
        return this.data.activities;
    }

    /**
     * Get the latest snapshot for each book
     */
    async getLatestSnapshots(): Promise<Map<string, ReadingSnapshot>> {
        await this.ensureLoaded();

        const latestByBook = new Map<string, ReadingSnapshot>();

        for (const snapshot of this.data.snapshots) {
            const existing = latestByBook.get(snapshot.bookId);
            if (!existing || snapshot.timestamp > existing.timestamp) {
                latestByBook.set(snapshot.bookId, snapshot);
            }
        }

        return latestByBook;
    }

    /**
     * Get reading history for a specific number of days
     */
    async getReadingHistory(days: number): Promise<Map<string, ReadingActivity[]>> {
        await this.ensureLoaded();

        const cutoffStr = addDays(this.getTodayDate(), -days);

        const historyByDate = new Map<string, ReadingActivity[]>();

        for (const activity of this.data.activities) {
            if (activity.date >= cutoffStr) {
                const existing = historyByDate.get(activity.date) || [];
                existing.push(activity);
                historyByDate.set(activity.date, existing);
            }
        }

        return historyByDate;
    }

    /**
     * Get streak data
     */
    async getStreaks(): Promise<StreakData> {
        await this.ensureLoaded();
        // A streak is only "current" if the last reading day was today or yesterday.
        const s = { ...this.data.streaks };
        const today = this.getTodayDate();
        if (s.lastReadDate && s.lastReadDate !== today && s.lastReadDate !== addDays(today, -1)) {
            s.current = 0;
        }
        return s;
    }

    /**
     * Days on which real reading happened (excludes the first sync of already-finished books).
     */
    getReadingDays(): Set<string> {
        const days = new Set<string>();
        for (const a of this.data.activities) {
            if (a.type === 'started' && (a.newProgress ?? 0) >= 100) continue;
            days.add(a.date);
        }
        return days;
    }

    /**
     * Recalculate streaks from the activity history (robust against missed syncs,
     * restarts and multiple devices - unlike counting up one day per sync).
     */
    async updateStreaks(_hasReadToday?: boolean): Promise<void> {
        await this.ensureLoaded();
        const days = this.getReadingDays();
        const today = this.getTodayDate();

        // current: consecutive days ending today (or yesterday - today may still come)
        let cursor = days.has(today) ? today : addDays(today, -1);
        let current = 0;
        while (days.has(cursor)) {
            current++;
            cursor = addDays(cursor, -1);
        }

        // longest run anywhere in history
        let longest = 0;
        for (const day of days) {
            if (days.has(addDays(day, -1))) continue; // not the start of a run
            let len = 0;
            let d = day;
            while (days.has(d)) {
                len++;
                d = addDays(d, 1);
            }
            longest = Math.max(longest, len);
        }

        const sorted = [...days].sort();
        this.data.streaks = {
            current,
            longest: Math.max(longest, this.data.streaks?.longest || 0, current),
            lastReadDate: sorted[sorted.length - 1] || '',
        };
    }

    /**
     * Remove only today's activities (and today's snapshots, so the next sync re-measures today).
     */
    async clearTodayActivities(): Promise<number> {
        await this.ensureLoaded();
        const today = this.getTodayDate();
        const before = this.data.activities.length;
        this.data.activities = this.data.activities.filter(a => a.date !== today);
        this.data.snapshots = this.data.snapshots.filter(s => s.date !== today);
        await this.updateStreaks();
        await this.save();
        return before - this.data.activities.length;
    }

    /**
     * Update last sync timestamp
     */
    async updateLastSync(): Promise<void> {
        await this.ensureLoaded();
        this.data.lastSync = new Date().toISOString();
    }

    /**
     * Get last sync timestamp
     */
    async getLastSync(): Promise<string> {
        await this.ensureLoaded();
        return this.data.lastSync;
    }

    /**
     * Get total progress delta for today across all books
     */
    async getTodayTotalProgressDelta(): Promise<number> {
        const activities = await this.getTodayActivity();
        return activities.reduce((sum, a) => sum + (a.progressDelta || 0), 0);
    }

    /**
     * Get count of books read (finished) in a given year
     */
    async getBooksFinishedInYear(year: number): Promise<number> {
        await this.ensureLoaded();

        const yearStr = year.toString();
        const finishedBooks = new Set<string>();

        for (const activity of this.data.activities) {
            if (activity.type === 'finished' && activity.date.startsWith(yearStr)) {
                finishedBooks.add(activity.bookId);
            }
        }

        return finishedBooks.size;
    }

    /**
     * Get count of books read (finished) in a given month
     */
    async getBooksFinishedInMonth(year: number, month: number): Promise<number> {
        await this.ensureLoaded();

        const monthStr = `${year}-${month.toString().padStart(2, '0')}`;
        const finishedBooks = new Set<string>();

        for (const activity of this.data.activities) {
            if (activity.type === 'finished' && activity.date.startsWith(monthStr)) {
                finishedBooks.add(activity.bookId);
            }
        }

        return finishedBooks.size;
    }

    /**
     * Clear all activities (recent activity log)
     */
    async clearActivities(): Promise<void> {
        await this.ensureLoaded();
        this.data.activities = [];
        await this.save();
    }

    /**
     * Clear all snapshots (progress history)
     */
    async clearSnapshots(): Promise<void> {
        await this.ensureLoaded();
        this.data.snapshots = [];
        await this.save();
    }

    /**
     * Delete all activities and snapshots for a specific book.
     * Used when abandoning a book (resetting progress to 0) to remove it from stats.
     */
    async deleteActivitiesForBook(bookId: string): Promise<void> {
        await this.ensureLoaded();

        // Remove activities for this book
        const originalActivityCount = this.data.activities.length;
        this.data.activities = this.data.activities.filter(a => a.bookId !== bookId);

        // Remove snapshots for this book
        const originalSnapshotCount = this.data.snapshots.length;
        this.data.snapshots = this.data.snapshots.filter(s => s.bookId !== bookId);

        // Streaks are derived from history, so they can simply be recomputed.
        this.data.streaks.longest = 0;
        await this.updateStreaks();

        console.log(`[ReadingTracker] Removed ${originalActivityCount - this.data.activities.length} activities and ${originalSnapshotCount - this.data.snapshots.length} snapshots for book ${bookId}`);
        await this.save();
    }

    /**
     * Reset streaks to zero
     */
    async resetStreaks(): Promise<void> {
        await this.ensureLoaded();
        this.data.streaks = {
            current: 0,
            longest: 0,
            lastReadDate: '',
        };
        await this.save();
    }

    /**
     * Reset all tracking data (full reset)
     */
    async resetAll(): Promise<void> {
        this.data = {
            version: 1,
            snapshots: [],
            activities: [],
            streaks: {
                current: 0,
                longest: 0,
                lastReadDate: '',
            },
            lastSync: '',
            bookPageCounts: {},
        };
        await this.save();
    }

    /**
     * Set page count for a book
     */
    async setBookPageCount(bookId: string, pageCount: number): Promise<void> {
        await this.ensureLoaded();
        console.log(`[ReadingTracker] Setting page count for ${bookId} to ${pageCount}`);
        if (!this.data.bookPageCounts) {
            this.data.bookPageCounts = {};
        }
        this.data.bookPageCounts[bookId] = pageCount;
        await this.save();
    }

    /**
     * Get page count for a book (returns undefined if not set)
     */
    async getBookPageCount(bookId: string): Promise<number | undefined> {
        await this.ensureLoaded();
        return this.data.bookPageCounts?.[bookId];
    }

    /**
     * Get all book page counts
     */
    async getAllBookPageCounts(): Promise<Record<string, number>> {
        await this.ensureLoaded();
        return this.data.bookPageCounts || {};
    }
}
