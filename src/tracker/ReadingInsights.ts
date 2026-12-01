import { ReadingActivity } from './ReadingDatabase';
import { addDays, localDateString } from '../utils/dates';

/**
 * Reading pace & sessions, derived from the sync history.
 *
 * What the data can and cannot tell us:
 *  - every progress activity carries the time the book's position last changed on the device
 *    (Pocketbook's `mtime`) and how far you got -> pages per day/week, time of day, weekday.
 *  - durations are not recorded by Pocketbook. When a long session is synced several times
 *    (auto-sync every N minutes), consecutive points of the same book give real
 *    pages-per-hour samples. Without enough samples the configured estimate is used.
 */

export interface ReadingSession {
    bookId: string;
    title: string;
    end: number;
    pages: number;
    points: number;
}

export interface BookPrediction {
    bookId: string;
    title: string;
    progress: number;
    pagesLeft: number;
    pagesPerDay: number;
    days: number | null;
    finishDate: Date | null;
    basis: 'book' | 'overall' | 'none';
}

export interface ReadingInsights {
    weekly: { start: string; pages: number }[];
    byHour: number[]; // 8 buckets of 3 hours (00-03, 03-06, ...), pages
    byWeekday: number[]; // Mon..Sun, pages
    speed: number; // pages / hour
    speedMeasured: boolean;
    speedSamples: number;
    sessions: ReadingSession[];
    avgSessionPages: number;
    avgSessionMinutes: number;
    pagesPerDay30: number;
    pagesPerReadingDay30: number;
    readingDays30: number;
    hoursRead30: number;
    bestHourBucket: number | null;
    bestWeekday: number | null;
    predictions: BookPrediction[];
    projectedBooksThisYear: number | null;
    hasTimedData: boolean;
}

const SESSION_GAP_MS = 90 * 60 * 1000;

export function computeInsights(opts: {
    activities: ReadingActivity[];
    pageCounts: Record<string, number>;
    defaultPages: number;
    fallbackSpeed: number;
    reading: { bookId: string; title: string; progress: number }[];
    finishedThisYear: number;
}): ReadingInsights {
    const { activities, pageCounts, defaultPages, fallbackSpeed } = opts;
    const pagesFor = (a: ReadingActivity) => Math.max(0, ((a.progressDelta || 0) / 100) * (pageCounts[a.bookId] || defaultPages));

    // Real reading: progress gains with a timestamp (the first sight of a book has no known time span)
    const reads = activities
        .filter(a => (a.type === 'progress' || a.type === 'finished') && (a.progressDelta || 0) > 0)
        .map(a => ({ a, t: a.timestamp || Date.parse(a.date + 'T12:00:00'), pages: pagesFor(a), timed: !!a.timestamp }))
        .sort((x, y) => x.t - y.t);

    const today = localDateString();

    // ---- weekly pages, last 12 weeks (weeks start on Monday)
    const monday = (d: Date) => {
        const x = new Date(d.getFullYear(), d.getMonth(), d.getDate());
        x.setDate(x.getDate() - ((x.getDay() + 6) % 7));
        return localDateString(x);
    };
    const thisWeek = monday(new Date());
    const weekly = Array.from({ length: 12 }, (_, i) => ({ start: addDays(thisWeek, -7 * (11 - i)), pages: 0 }));
    const weekIndex = new Map(weekly.map((w, i) => [w.start, i]));

    const byHour = new Array(8).fill(0);
    const byWeekday = new Array(7).fill(0);
    const cutoff30 = addDays(today, -29);
    let pages30 = 0;
    const days30 = new Set<string>();

    for (const r of reads) {
        const d = new Date(r.t);
        const wi = weekIndex.get(monday(d));
        if (wi !== undefined) weekly[wi].pages += r.pages;
        if (r.timed) byHour[Math.floor(d.getHours() / 3)] += r.pages;
        byWeekday[(d.getDay() + 6) % 7] += r.pages;
        if (r.a.date >= cutoff30) {
            pages30 += r.pages;
            days30.add(r.a.date);
        }
    }
    weekly.forEach(w => (w.pages = Math.round(w.pages)));

    // ---- sessions and measured speed
    const sessions: ReadingSession[] = [];
    const samples: number[] = [];
    const open = new Map<string, ReadingSession & { lastT: number }>();
    for (const r of reads) {
        const s = open.get(r.a.bookId);
        if (s && r.timed && r.t - s.lastT <= SESSION_GAP_MS) {
            const hours = (r.t - s.lastT) / 3600000;
            if (hours >= 1 / 6) {
                const pph = r.pages / hours;
                if (pph >= 5 && pph <= 250) samples.push(pph);
            }
            s.pages += r.pages;
            s.points++;
            s.end = r.t;
            s.lastT = r.t;
        } else {
            const fresh = { bookId: r.a.bookId, title: r.a.title, end: r.t, pages: r.pages, points: 1, lastT: r.t };
            open.set(r.a.bookId, fresh);
            sessions.push(fresh);
        }
    }
    samples.sort((a, b) => a - b);
    const speedMeasured = samples.length >= 3;
    const speed = speedMeasured ? samples[Math.floor(samples.length / 2)] : fallbackSpeed;
    const sessionPages = sessions.map(s => s.pages).filter(p => p >= 1);
    const avgSessionPages = sessionPages.length ? sessionPages.reduce((a, b) => a + b, 0) / sessionPages.length : 0;

    const pagesPerDay30 = pages30 / 30;
    const pagesPerReadingDay30 = days30.size ? pages30 / days30.size : 0;

    // ---- finish predictions: the book's own recent pace, else overall pace
    const predictions: BookPrediction[] = opts.reading.map(book => {
        const total = pageCounts[book.bookId] || defaultPages;
        const pagesLeft = Math.max(0, Math.round(((100 - book.progress) / 100) * total));
        const recent = reads.filter(r => r.a.bookId === book.bookId && r.a.date >= cutoff30);
        let pagesPerDay = 0;
        let basis: BookPrediction['basis'] = 'none';
        if (recent.length > 0) {
            const span = Math.max(7, Math.ceil((Date.now() - recent[0].t) / 864e5));
            pagesPerDay = recent.reduce((sum, r) => sum + r.pages, 0) / span;
            basis = 'book';
        } else if (pagesPerDay30 > 0) {
            pagesPerDay = pagesPerDay30 / Math.max(1, opts.reading.length);
            basis = 'overall';
        }
        const days = pagesPerDay > 0 ? Math.ceil(pagesLeft / pagesPerDay) : null;
        // beyond a year the estimate says more about missing data than about your pace
        const finishDate = days !== null && days <= 365 ? new Date(Date.now() + days * 864e5) : null;
        return { bookId: book.bookId, title: book.title, progress: book.progress, pagesLeft, pagesPerDay, days, finishDate, basis };
    });

    // ---- year projection
    const now = new Date();
    const daysLeft = Math.ceil((new Date(now.getFullYear(), 11, 31).getTime() - now.getTime()) / 864e5);
    const projectedBooksThisYear = pagesPerDay30 > 0 ? opts.finishedThisYear + Math.floor((pagesPerDay30 * daysLeft) / defaultPages) : null;

    const maxIndex = (arr: number[]) => {
        const m = Math.max(...arr);
        return m > 0 ? arr.indexOf(m) : null;
    };

    return {
        weekly,
        byHour: byHour.map(Math.round),
        byWeekday: byWeekday.map(Math.round),
        speed: Math.round(speed),
        speedMeasured,
        speedSamples: samples.length,
        sessions,
        avgSessionPages: Math.round(avgSessionPages),
        avgSessionMinutes: speed > 0 ? Math.round((avgSessionPages / speed) * 60) : 0,
        pagesPerDay30: Math.round(pagesPerDay30 * 10) / 10,
        pagesPerReadingDay30: Math.round(pagesPerReadingDay30),
        readingDays30: days30.size,
        hoursRead30: speed > 0 ? Math.round((pages30 / speed) * 10) / 10 : 0,
        bestHourBucket: maxIndex(byHour),
        bestWeekday: maxIndex(byWeekday),
        predictions,
        projectedBooksThisYear,
        hasTimedData: reads.some(r => r.timed),
    };
}
