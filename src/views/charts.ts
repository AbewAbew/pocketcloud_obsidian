/**
 * Minimal, dependency-free SVG bar chart (single series, sequential hue).
 * - thin bars with a 2px gap, 4px rounded data-end anchored to the baseline
 * - recessive baseline + one max gridline, labels in text colours (never the bar colour)
 * - hover/focus tooltip per bar, and a data table for screen readers / exact values
 */
export interface BarDatum {
    label: string; // axis label (may be '' to skip)
    title: string; // tooltip heading, e.g. "Week of 3 Nov"
    value: number;
    emphasis?: boolean; // e.g. the current week
}

export function barChart(
    container: HTMLElement,
    data: BarDatum[],
    opts: { height?: number; unit: string; ariaLabel: string; tableHeader: [string, string] }
): void {
    const H = opts.height ?? 120;
    const W = 600; // viewBox width; scales to the container
    const padTop = 16;
    const padBottom = 1;
    const plotH = H - padTop - padBottom;
    const gap = 2;
    const n = Math.max(1, data.length);
    const slot = W / n;
    const barW = Math.max(3, Math.min(34, slot - gap));
    const max = Math.max(1, ...data.map(d => d.value));

    const wrap = container.createDiv({ cls: 'pb-chart' });
    const svgNS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(svgNS, 'svg');
    svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
    svg.setAttribute('preserveAspectRatio', 'none');
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', opts.ariaLabel);
    svg.classList.add('pb-chart-svg');
    svg.style.height = `${H}px`;
    wrap.appendChild(svg);

    // max gridline + baseline (recessive)
    const grid = document.createElementNS(svgNS, 'line');
    grid.setAttribute('x1', '0');
    grid.setAttribute('x2', String(W));
    grid.setAttribute('y1', String(padTop));
    grid.setAttribute('y2', String(padTop));
    grid.classList.add('pb-chart-grid');
    svg.appendChild(grid);
    const base = document.createElementNS(svgNS, 'line');
    base.setAttribute('x1', '0');
    base.setAttribute('x2', String(W));
    base.setAttribute('y1', String(padTop + plotH));
    base.setAttribute('y2', String(padTop + plotH));
    base.classList.add('pb-chart-base');
    svg.appendChild(base);

    const maxLabel = wrap.createDiv({ cls: 'pb-chart-max', text: `${max.toLocaleString()} ${opts.unit}` });
    maxLabel.setAttr('aria-hidden', 'true');

    const tooltip = wrap.createDiv({ cls: 'pb-chart-tooltip' });
    tooltip.setAttr('role', 'status');
    const show = (d: BarDatum, x: number) => {
        tooltip.empty();
        tooltip.createDiv({ cls: 'pb-chart-tooltip-title', text: d.title });
        tooltip.createDiv({ cls: 'pb-chart-tooltip-value', text: `${d.value.toLocaleString()} ${opts.unit}` });
        tooltip.addClass('is-visible');
        const pct = (x / W) * 100;
        tooltip.style.left = `${Math.min(88, Math.max(12, pct))}%`;
    };
    const hide = () => tooltip.removeClass('is-visible');

    data.forEach((d, i) => {
        const x = i * slot + (slot - barW) / 2;
        const h = d.value > 0 ? Math.max(3, (d.value / max) * plotH) : 0;
        const y = padTop + plotH - h;
        const r = Math.min(4, barW / 2, h);
        if (h > 0) {
            const bar = document.createElementNS(svgNS, 'path');
            // rounded top corners only; flat on the baseline
            bar.setAttribute(
                'd',
                `M${x},${padTop + plotH} V${y + r} Q${x},${y} ${x + r},${y} H${x + barW - r} Q${x + barW},${y} ${x + barW},${y + r} V${padTop + plotH} Z`
            );
            bar.classList.add('pb-chart-bar');
            if (d.emphasis) bar.classList.add('is-emphasis');
            svg.appendChild(bar);
        }
        // generous hit target (whole column)
        const hit = document.createElementNS(svgNS, 'rect');
        hit.setAttribute('x', String(i * slot));
        hit.setAttribute('y', '0');
        hit.setAttribute('width', String(slot));
        hit.setAttribute('height', String(H));
        hit.setAttribute('tabindex', '0');
        hit.setAttribute('aria-label', `${d.title}: ${d.value} ${opts.unit}`);
        hit.classList.add('pb-chart-hit');
        hit.addEventListener('mouseenter', () => show(d, i * slot + slot / 2));
        hit.addEventListener('focus', () => show(d, i * slot + slot / 2));
        hit.addEventListener('mouseleave', hide);
        hit.addEventListener('blur', hide);
        svg.appendChild(hit);
    });

    // axis labels as HTML (crisp text, no SVG scaling distortion)
    const labels = wrap.createDiv({ cls: 'pb-chart-labels' });
    labels.style.gridTemplateColumns = `repeat(${n}, 1fr)`;
    data.forEach(d => labels.createSpan({ text: d.label }));

    const table = wrap.createEl('details', { cls: 'pb-chart-table' });
    table.createEl('summary', { text: 'Show data' });
    const t = table.createEl('table');
    const head = t.createEl('tr');
    head.createEl('th', { text: opts.tableHeader[0] });
    head.createEl('th', { text: opts.tableHeader[1] });
    for (const d of data) {
        const row = t.createEl('tr');
        row.createEl('td', { text: d.title });
        row.createEl('td', { text: d.value.toLocaleString() });
    }
}
