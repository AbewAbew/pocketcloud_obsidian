import { App, Notice, TFile, normalizePath } from 'obsidian';
import type PocketbookCloudHighlightsImporterPlugin from '../main';
import type { HighlightItem } from './HighlightIndex';
import { sanitizeFileName } from '../utils/books';

/**
 * Renders a highlight as a shareable quote card (1080x1350 PNG): parchment, the quote set in a
 * serif italic sized to fit, gilt rules, the book's cover and title.
 */
export async function createQuoteCard(app: App, plugin: PocketbookCloudHighlightsImporterPlugin, h: HighlightItem): Promise<TFile | null> {
    const W = 1080, H = 1350, M = 110;
    const canvas = document.createElement('canvas');
    canvas.width = W;
    canvas.height = H;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    const accent = getComputedStyle(document.documentElement).getPropertyValue('--pb-accent').trim() || '#b08a1e';

    // parchment
    const bg = ctx.createLinearGradient(0, 0, W, H);
    bg.addColorStop(0, '#f7eed9');
    bg.addColorStop(1, '#e6d5b0');
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, W, H);
    // faint paper fibres (few strokes keep the PNG small - per-pixel noise made 3 MB files)
    ctx.save();
    ctx.globalAlpha = 0.05;
    ctx.strokeStyle = '#6b4a20';
    ctx.lineWidth = 1;
    for (let i = 0; i < 140; i++) {
        const x = Math.random() * W, y = Math.random() * H, len = 20 + Math.random() * 60, a = Math.random() * Math.PI;
        ctx.beginPath();
        ctx.moveTo(x, y);
        ctx.lineTo(x + Math.cos(a) * len, y + Math.sin(a) * len);
        ctx.stroke();
    }
    ctx.restore();
    // vignette
    const vig = ctx.createRadialGradient(W / 2, H / 2, W * 0.35, W / 2, H / 2, W * 0.85);
    vig.addColorStop(0, 'rgba(0,0,0,0)');
    vig.addColorStop(1, 'rgba(70,45,15,0.22)');
    ctx.fillStyle = vig;
    ctx.fillRect(0, 0, W, H);

    // gilt double frame
    ctx.strokeStyle = accent;
    ctx.lineWidth = 3;
    ctx.strokeRect(40, 40, W - 80, H - 80);
    ctx.lineWidth = 1;
    ctx.strokeRect(54, 54, W - 108, H - 108);

    // opening quote mark
    ctx.fillStyle = accent;
    ctx.globalAlpha = 0.55;
    ctx.font = 'bold 220px Georgia, serif';
    ctx.textBaseline = 'top';
    ctx.fillText('“', M - 10, 70);
    ctx.globalAlpha = 1;

    // quote text: largest size that fits the text box
    const text = h.quote || h.note;
    const boxTop = 300, boxBottom = H - 400, boxW = W - 2 * M;
    let size = 64;
    let lines: string[] = [];
    for (; size >= 26; size -= 2) {
        ctx.font = `italic ${size}px Georgia, 'Times New Roman', serif`;
        lines = wrap(ctx, text, boxW);
        if (lines.length * size * 1.42 <= boxBottom - boxTop) break;
    }
    if (lines.length * size * 1.42 > boxBottom - boxTop) {
        const maxLines = Math.floor((boxBottom - boxTop) / (size * 1.42));
        lines = lines.slice(0, maxLines);
        lines[lines.length - 1] = lines[lines.length - 1].replace(/\s*\S*$/, ' …');
    }
    ctx.fillStyle = '#2b1d10';
    const blockH = lines.length * size * 1.42;
    let y = boxTop + (boxBottom - boxTop - blockH) / 2;
    for (const line of lines) {
        ctx.fillText(line, M, y);
        y += size * 1.42;
    }

    // rule
    ctx.fillStyle = accent;
    ctx.fillRect(M, H - 330, 120, 3);

    // cover + title
    let textX = M;
    const coverFile = plugin.covers.getLocalFile(h.bookTitle) ?? findCoverByPath(app, plugin, h);
    if (coverFile) {
        try {
            const bitmap = await createImageBitmap(new Blob([await app.vault.readBinary(coverFile)]));
            const ch = 190, cw = Math.round((bitmap.width / bitmap.height) * ch);
            ctx.save();
            ctx.shadowColor = 'rgba(0,0,0,0.35)';
            ctx.shadowBlur = 18;
            ctx.shadowOffsetY = 6;
            ctx.drawImage(bitmap, M, H - 290, cw, ch);
            ctx.restore();
            bitmap.close();
            textX = M + cw + 36;
        } catch {
            // no cover
        }
    }
    ctx.fillStyle = '#2b1d10';
    ctx.font = "bold 44px Georgia, 'Times New Roman', serif";
    const titleLines = wrap(ctx, h.bookTitle, W - M - textX).slice(0, 2);
    let ty = H - 280;
    for (const l of titleLines) {
        ctx.fillText(l, textX, ty);
        ty += 54;
    }
    if (h.author) {
        ctx.fillStyle = '#6b5032';
        ctx.font = "italic 34px Georgia, 'Times New Roman', serif";
        ctx.fillText(h.author, textX, ty + 6);
    }

    // JPEG for the saved file (~200 KB instead of ~2 MB); PNG only for the clipboard
    const jpeg: Blob | null = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.92));
    if (!jpeg) return null;

    const folder = normalizePath(`${plugin.settings.covers_folder || 'Attachments'}/Quote cards`);
    if (!app.vault.getAbstractFileByPath(folder)) await app.vault.createFolder(folder).catch(() => undefined);
    const path = normalizePath(`${folder}/${sanitizeFileName(h.bookTitle).slice(0, 60)} - ${h.uuid.slice(0, 8)}.jpg`);
    const existing = app.vault.getAbstractFileByPath(path);
    const bytes = await jpeg.arrayBuffer();
    let file: TFile;
    if (existing instanceof TFile) {
        await app.vault.modifyBinary(existing, bytes);
        file = existing;
    } else {
        file = await app.vault.createBinary(path, bytes);
    }
    // copy to clipboard (best effort, never blocks saving - permission prompts can hang)
    const copied = await Promise.race([
        new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/png'))
            .then(png => (png ? navigator.clipboard.write([new ClipboardItem({ 'image/png': png })]) : Promise.reject()))
            .then(() => true)
            .catch(() => false),
        new Promise<boolean>(resolve => window.setTimeout(() => resolve(false), 2000)),
    ]);
    new Notice(copied ? '🖼️ Quote card saved and copied to the clipboard' : `🖼️ Quote card saved to ${folder}`);
    return file;
}

function findCoverByPath(app: App, plugin: PocketbookCloudHighlightsImporterPlugin, h: HighlightItem): TFile | null {
    const note = app.vault.getAbstractFileByPath(h.path);
    if (!(note instanceof TFile)) return null;
    const cover = app.metadataCache.getFileCache(note)?.frontmatter?.cover;
    if (typeof cover !== 'string') return null;
    const f = app.vault.getAbstractFileByPath(decodeURIComponent(cover));
    return f instanceof TFile ? f : plugin.covers.getLocalFile(note.basename);
}

function wrap(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string[] {
    const out: string[] = [];
    for (const para of text.split(/\n+/)) {
        let line = '';
        for (const word of para.split(/\s+/)) {
            const test = line ? `${line} ${word}` : word;
            if (ctx.measureText(test).width > maxWidth && line) {
                out.push(line);
                line = word;
            } else line = test;
        }
        if (line) out.push(line);
    }
    return out;
}
