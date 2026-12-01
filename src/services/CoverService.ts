import { App, TFile, normalizePath, requestUrl } from 'obsidian';
import type PocketbookCloudHighlightsImporterPlugin from '../main';
import { sanitizeFileName } from '../utils/books';

/**
 * One place that knows how to get a book cover.
 *
 * Pocketbook cover links are signed and expire, and the cover hosts send no CORS headers,
 * so every cover is downloaded once with Obsidian's requestUrl and kept in the covers folder.
 * Views then show the local file (fast, offline, never expires).
 */
export class CoverService {
    private inFlight = new Map<string, Promise<TFile | null>>();
    private colorCache = new Map<string, string>();

    constructor(private app: App, private plugin: PocketbookCloudHighlightsImporterPlugin) {}

    private get folder(): string {
        return normalizePath(this.plugin.settings.covers_folder || 'Attachments');
    }

    localPath(title: string): string {
        return normalizePath(`${this.folder}/${sanitizeFileName(title)}.jpg`);
    }

    getLocalFile(title: string): TFile | null {
        const f = this.app.vault.getAbstractFileByPath(this.localPath(title));
        return f instanceof TFile ? f : null;
    }

    /** Resource URL for an already-downloaded cover, or null. */
    getLocalSrc(title: string): string | null {
        const f = this.getLocalFile(title);
        return f ? this.app.vault.getResourcePath(f) : null;
    }

    /** Make sure the cover for `title` exists locally, downloading from `remoteUrl` if needed. */
    async ensure(title: string, remoteUrl?: string): Promise<TFile | null> {
        const existing = this.getLocalFile(title);
        if (existing || !remoteUrl) return existing;

        const path = this.localPath(title);
        const pending = this.inFlight.get(path);
        if (pending) return pending;

        const job = this.download(path, remoteUrl).finally(() => this.inFlight.delete(path));
        this.inFlight.set(path, job);
        return job;
    }

    private async download(path: string, url: string): Promise<TFile | null> {
        try {
            let response = await requestUrl({ url, method: 'GET', throw: false });
            const token = this.plugin.settings.access_token;
            if (response.status !== 200 && token && url.includes('pocketbook')) {
                response = await requestUrl({
                    url,
                    method: 'GET',
                    throw: false,
                    headers: { Authorization: `Bearer ${token}` },
                });
            }
            if (response.status !== 200 || !response.arrayBuffer?.byteLength) {
                console.warn(`[Covers] Download failed (HTTP ${response.status}) for ${path}`);
                return null;
            }
            if (!this.app.vault.getAbstractFileByPath(this.folder)) {
                await this.app.vault.createFolder(this.folder).catch(() => undefined);
            }
            const again = this.app.vault.getAbstractFileByPath(path);
            if (again instanceof TFile) return again;
            return await this.app.vault.createBinary(path, response.arrayBuffer);
        } catch (e) {
            console.warn(`[Covers] Download error for ${path}:`, e);
            return null;
        }
    }

    /**
     * Fill `container` with the cover image: local file immediately if present, otherwise a
     * placeholder that is swapped for the image once downloaded.
     */
    render(container: HTMLElement, title: string, remoteUrl?: string, opts: { cls?: string; placeholder?: string } = {}): void {
        const cls = opts.cls ?? 'pb-cover-img';
        const local = this.getLocalSrc(title);
        if (local) {
            container.createEl('img', { cls, attr: { src: local, alt: title, loading: 'lazy' } });
            return;
        }
        const ph = container.createDiv({ cls: 'pb-cover-placeholder' });
        ph.createSpan({ text: opts.placeholder ?? this.initials(title) });
        if (!remoteUrl) return;
        ph.addClass('is-loading');
        this.ensure(title, remoteUrl).then(file => {
            if (!ph.isConnected) return;
            if (file) {
                ph.replaceWith(createEl('img', { cls, attr: { src: this.app.vault.getResourcePath(file), alt: title } }));
                return;
            }
            // Could not store it - try showing the remote image directly, keep initials if that fails too
            const img = createEl('img', { cls, attr: { src: remoteUrl, alt: title } });
            img.addEventListener('load', () => ph.isConnected && ph.replaceWith(img), { once: true });
            img.addEventListener('error', () => ph.removeClass('is-loading'), { once: true });
        });
    }

    private initials(title: string): string {
        return (title.match(/\b\p{L}/gu) || ['?']).slice(0, 2).join('').toUpperCase();
    }

    private spineCache = new Map<string, SpineArt | null>();

    /**
     * Everything needed to draw a realistic spine for a book, derived from its cover:
     *  - `strip`: the cover's left edge stretched into a spine-shaped image (spines continue the cover art)
     *  - `base`: dominant colour, `accent`: the most vivid colour (labels, ribbons), `light`: is the edge light?
     */
    async spineArt(title: string, remoteUrl?: string): Promise<SpineArt | null> {
        if (this.spineCache.has(title)) return this.spineCache.get(title)!;
        let art: SpineArt | null = null;
        const file = await this.ensure(title, remoteUrl);
        if (file) {
            try {
                const bitmap = await createImageBitmap(new Blob([await this.app.vault.readBinary(file)]));
                art = this.analyseCover(bitmap);
                bitmap.close();
            } catch (e) {
                art = null;
            }
        }
        this.spineCache.set(title, art);
        return art;
    }

    /**
     * Same as spineArt, for covers that should not be stored in the vault (wishlist books):
     * downloaded into memory once per session.
     */
    async spineArtFromUrl(url: string): Promise<SpineArt | null> {
        const key = `url:${url}`;
        if (this.spineCache.has(key)) return this.spineCache.get(key)!;
        let art: SpineArt | null = null;
        try {
            const response = await requestUrl({ url, method: 'GET', throw: false });
            if (response.status === 200 && response.arrayBuffer?.byteLength) {
                const bitmap = await createImageBitmap(new Blob([response.arrayBuffer]));
                art = this.analyseCover(bitmap);
                bitmap.close();
            }
        } catch {
            art = null;
        }
        this.spineCache.set(key, art);
        return art;
    }

    private analyseCover(bitmap: ImageBitmap): SpineArt {
        const W = 72, H = 420; // spine texture (rendered at ~2x of the on-screen spine)
        const canvas = document.createElement('canvas');
        canvas.width = W;
        canvas.height = H;
        const ctx = canvas.getContext('2d', { willReadFrequently: true })!;

        // 1) spine art: a strip just inside the left edge (skip the outer 1.5% - often a scan border)
        const sx = Math.floor(bitmap.width * 0.015);
        const sw = Math.max(2, Math.floor(bitmap.width * 0.09));
        ctx.filter = 'blur(0.6px) saturate(1.08)';
        ctx.drawImage(bitmap, sx, 0, sw, bitmap.height, 0, 0, W, H);
        ctx.filter = 'none';
        const strip = canvas.toDataURL('image/jpeg', 0.82);

        // edge colour + brightness (decides text colour)
        const edge = ctx.getImageData(0, 0, W, H).data;
        let r = 0, g = 0, b = 0, lumSum = 0, n = 0;
        for (let i = 0; i < edge.length; i += 16) {
            r += edge[i];
            g += edge[i + 1];
            b += edge[i + 2];
            lumSum += 0.2126 * edge[i] + 0.7152 * edge[i + 1] + 0.0722 * edge[i + 2];
            n++;
        }
        const edgeColor: [number, number, number] = [r / n, g / n, b / n];
        // how busy is the strip? (high variance = photo/illustration; low = flat colour)
        let variance = 0;
        const mean = lumSum / n;
        for (let i = 0; i < edge.length; i += 16) {
            const l = 0.2126 * edge[i] + 0.7152 * edge[i + 1] + 0.0722 * edge[i + 2];
            variance += (l - mean) ** 2;
        }
        variance = Math.sqrt(variance / n);

        // 2) whole-cover palette: dominant (most common bucket) and most vivid colour
        const small = document.createElement('canvas');
        small.width = 32;
        small.height = 48;
        const sctx = small.getContext('2d', { willReadFrequently: true })!;
        sctx.drawImage(bitmap, 0, 0, 32, 48);
        const px = sctx.getImageData(0, 0, 32, 48).data;
        const buckets = new Map<string, { c: [number, number, number]; count: number }>();
        let vivid: [number, number, number] = edgeColor;
        let vividScore = -1;
        for (let i = 0; i < px.length; i += 4) {
            const c: [number, number, number] = [px[i], px[i + 1], px[i + 2]];
            const key = c.map(v => v >> 5).join(',');
            const bucket = buckets.get(key);
            if (bucket) {
                bucket.count++;
                bucket.c = bucket.c.map((v, k) => v + (c[k] - v) / bucket.count) as [number, number, number];
            } else buckets.set(key, { c, count: 1 });
            const max = Math.max(...c), min = Math.min(...c);
            const sat = max === 0 ? 0 : (max - min) / max;
            const score = sat * (max / 255) * (1 - Math.abs(max / 255 - 0.6));
            if (score > vividScore) {
                vividScore = score;
                vivid = c;
            }
        }
        const dominant = [...buckets.values()].sort((a, b) => b.count - a.count)[0]?.c ?? edgeColor;

        const lum = (c: number[]) => (0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]) / 255;
        const css = (c: number[], k = 1) => `rgb(${c.map(v => Math.round(Math.max(0, Math.min(255, v * k)))).join(', ')})`;
        return {
            strip,
            busy: variance > 38,
            edge: css(edgeColor),
            light: lum(edgeColor) > 0.58,
            base: bindingColor(dominant, vivid, vividScore),
            baseLight: false,
            accent: css(vividScore > 0.12 ? vivid : dominant),
        };
    }

    /**
     * Average colour of the left edge of the cover (used for book spines).
     * Decodes the bytes ourselves, so the canvas is never "tainted" by a cross-origin image.
     */
    async spineColor(title: string, remoteUrl?: string): Promise<string | null> {
        const cached = this.colorCache.get(title);
        if (cached) return cached;
        const file = await this.ensure(title, remoteUrl);
        if (!file) return null;
        try {
            const bytes = await this.app.vault.readBinary(file);
            const bitmap = await createImageBitmap(new Blob([bytes]));
            const canvas = document.createElement('canvas');
            canvas.width = 1;
            canvas.height = 50;
            const ctx = canvas.getContext('2d');
            if (!ctx) return null;
            const sampleWidth = Math.max(1, Math.floor(bitmap.width * 0.06));
            ctx.drawImage(bitmap, 0, 0, sampleWidth, bitmap.height, 0, 0, 1, 50);
            bitmap.close();
            const data = ctx.getImageData(0, 0, 1, 50).data;
            let r = 0, g = 0, b = 0;
            for (let i = 0; i < data.length; i += 4) {
                r += data[i];
                g += data[i + 1];
                b += data[i + 2];
            }
            const n = data.length / 4;
            // darken a little so light text stays readable on the spine
            const color = `rgb(${Math.floor((r / n) * 0.8)}, ${Math.floor((g / n) * 0.8)}, ${Math.floor((b / n) * 0.8)})`;
            this.colorCache.set(title, color);
            return color;
        } catch (e) {
            return null;
        }
    }
}

export interface SpineArt {
    /** data URL of the cover's left edge, spine shaped */
    strip: string;
    /** strip is a busy photo/illustration (text needs a backing plate) */
    busy: boolean;
    /** average edge colour */
    edge: string;
    /** edge is light (dark text) */
    light: boolean;
    /** dominant cover colour (cloth / leather bindings) */
    base: string;
    baseLight: boolean;
    /** most vivid cover colour (labels, ribbon, headband) */
    accent: string;
}

/**
 * Colour for a cloth/leather binding. Covers are often mostly black, white or grey (photos, type on
 * plain backgrounds) - binding every one of those in black makes a shelf of identical spines.
 * Use the cover's characteristic hue instead, at a lightness that still reads as coloured cloth.
 */
function bindingColor(dominant: [number, number, number], vivid: [number, number, number], vividScore: number): string {
    const [h, sat, l] = rgbToHsl(dominant);
    let hue = h, s = sat, light = l;
    if (sat < 0.22 || l < 0.12 || l > 0.85) {
        const [vh, vs] = rgbToHsl(vivid);
        if (vividScore > 0.08 && vs > 0.25) {
            hue = vh;
            s = vs;
        } else {
            s = Math.min(sat, 0.12); // genuinely colourless cover: a warm neutral, not pure black
            hue = sat < 0.05 ? 30 : h;
        }
    }
    s = Math.max(0.28, Math.min(s, 0.7));
    light = Math.max(0.26, Math.min(light < 0.12 || light > 0.85 ? 0.34 : light, 0.48));
    if (sat < 0.05 && s <= 0.28) s = 0.12; // colourless stays neutral
    return `hsl(${Math.round(hue)}, ${Math.round(s * 100)}%, ${Math.round(light * 100)}%)`;
}

function rgbToHsl([r, g, b]: [number, number, number]): [number, number, number] {
    r /= 255;
    g /= 255;
    b /= 255;
    const max = Math.max(r, g, b), min = Math.min(r, g, b);
    const l = (max + min) / 2;
    if (max === min) return [0, 0, l];
    const d = max - min;
    const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    let h = max === r ? (g - b) / d + (g < b ? 6 : 0) : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
    return [h * 60, s, l];
}
