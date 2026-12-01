/**
 * All reading dates are stored as LOCAL calendar days (YYYY-MM-DD).
 * (Earlier versions mixed UTC and local dates, which put late-night reading on the wrong day.)
 */
export function localDateString(date: Date = new Date()): string {
    const y = date.getFullYear();
    const m = String(date.getMonth() + 1).padStart(2, '0');
    const d = String(date.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
}

export function addDays(dateStr: string, days: number): string {
    const [y, m, d] = dateStr.split('-').map(Number);
    return localDateString(new Date(y, m - 1, d + days));
}

/** "just now", "5 min ago", "3 h ago", "2 days ago" */
export function relativeTime(iso: string | number | Date | undefined): string {
    if (!iso) return 'never';
    const then = new Date(iso).getTime();
    if (isNaN(then)) return 'never';
    const diff = Math.max(0, Date.now() - then);
    const min = Math.round(diff / 60000);
    if (min < 1) return 'just now';
    if (min < 60) return `${min} min ago`;
    const h = Math.round(min / 60);
    if (h < 24) return `${h} h ago`;
    const days = Math.round(h / 24);
    return days === 1 ? 'yesterday' : `${days} days ago`;
}

export function greeting(date: Date = new Date()): string {
    const h = date.getHours();
    if (h < 5) return 'Reading late tonight';
    if (h < 12) return 'Good morning';
    if (h < 18) return 'Good afternoon';
    return 'Good evening';
}
