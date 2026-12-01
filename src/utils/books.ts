import { PocketbookCloudBook } from '../apiclient';

/** Reading progress 0-100 for a Pocketbook book (API has used both read_percent and percent). */
export function bookProgress(book: Partial<PocketbookCloudBook> & { read_percent?: number; percent?: string }): number {
    const raw = book.read_percent ?? parseFloat(book.percent || '0');
    const p = Number.isFinite(raw) ? Number(raw) : 0;
    if (book.read_status === 'read' && p === 0) return 100;
    return Math.max(0, Math.min(100, p));
}

export function isCompleted(book: Partial<PocketbookCloudBook> & { read_percent?: number; percent?: string }): boolean {
    return book.read_status === 'read' || bookProgress(book) >= 100;
}

/** Authors as a display string. Metadata authors can be a string or an array. */
export function authorString(book: Partial<PocketbookCloudBook>): string {
    const raw: unknown = book.metadata?.authors;
    if (Array.isArray(raw)) return raw.filter(Boolean).join(', ');
    return typeof raw === 'string' ? raw : '';
}

export function firstAuthor(book: Partial<PocketbookCloudBook>): string {
    const raw: unknown = book.metadata?.authors;
    if (Array.isArray(raw)) return raw[0] || '';
    return typeof raw === 'string' ? raw : '';
}

export function bookTitle(book: Partial<PocketbookCloudBook>): string {
    return book.metadata?.title || book.title || 'Untitled';
}

/** Characters that cannot appear in vault file names. */
export function sanitizeFileName(name: string): string {
    return name.replace(/[\\/:*?"<>|]/g, '').trim();
}

export function remoteCoverUrl(book: Partial<PocketbookCloudBook>): string | undefined {
    return book.metadata?.cover?.[0]?.path || undefined;
}
