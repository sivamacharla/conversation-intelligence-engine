/**
 * Static SVG bar charts for the evaluation reports: no library, the same output for the same numbers.
 * Colours are the first slots of a palette checked for colour-blind readers; every bar also carries
 * its value, and the numbers are in a table next to the chart.
 */
export interface BarRow {
  name: string;
  /** What to aim for, drawn as a dashed line across this row, or null. */
  target: number | null;
  /** One share (0-1) per series; null when there is none. */
  values: Array<number | null>;
}
export interface BarPanel {
  title: string;
  note: string;
  rows: BarRow[];
}

const SERIES = ['#257de0', '#f47230', '#00b894', '#f2a600'];
const INK = '#191919';
const MUTED = '#666666';
const GRID = '#e4e4e4';
const BAR = 16;
const GAP = 2;
const ROW_PAD = 22;
const LABELS = 168;
const PLOT = 300;
const PANEL_GAP = 44;

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
const pct = (x: number) => `${(x * 100).toFixed(1)}%`;

/** Grouped horizontal bars, one panel beside the other, all on the same 0-100% axis. */
export function barChart(options: { title: string; subtitle: string; series: string[]; panels: BarPanel[] }): string {
  const { title, subtitle, series, panels } = options;
  if (series.length > SERIES.length) throw new RangeError(`at most ${SERIES.length} series fit one chart`);
  const rowHeight = series.length * BAR + (series.length - 1) * GAP + ROW_PAD;
  const top = 128;
  const rows = Math.max(...panels.map((p) => p.rows.length));
  const width = 24 + panels.length * (LABELS + PLOT) + (panels.length - 1) * PANEL_GAP + 56;
  const height = top + rows * rowHeight + 40;
  const text = (x: number, y: number, s: string, o: { size?: number; fill?: string; anchor?: string; weight?: number } = {}) => `<text x="${x}" y="${y}" font-size="${o.size ?? 12}" fill="${o.fill ?? INK}"${o.anchor ? ` text-anchor="${o.anchor}"` : ''}${o.weight ? ` font-weight="${o.weight}"` : ''}>${esc(s)}</text>`;
  const out: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" font-family="system-ui, -apple-system, Segoe UI, sans-serif" role="img" aria-label="${esc(`${title}. ${subtitle}`)}">`,
    `<rect width="${width}" height="${height}" fill="#ffffff"/>`,
    text(24, 32, title, { size: 17, weight: 600 }),
    text(24, 52, subtitle, { fill: MUTED }),
  ];
  let lx = 24;
  series.forEach((name, i) => {
    out.push(`<rect x="${lx}" y="66" width="12" height="12" rx="3" fill="${SERIES[i]}"/>`, text(lx + 18, 76, name));
    lx += 18 + name.length * 6.6 + 24;
  });
  out.push(`<line x1="${lx}" y1="72" x2="${lx + 22}" y2="72" stroke="${MUTED}" stroke-width="1.5" stroke-dasharray="6 4"/>`, text(lx + 28, 76, 'target'));
  panels.forEach((panel, p) => {
    const x0 = 24 + p * (LABELS + PLOT + PANEL_GAP);
    const plot = x0 + LABELS;
    out.push(text(x0, 102, panel.title, { size: 13, weight: 600 }), text(x0, 118, panel.note, { size: 11, fill: MUTED }));
    const bottom = top + panel.rows.length * rowHeight;
    for (const tick of [0, 0.25, 0.5, 0.75, 1]) {
      const x = plot + tick * PLOT;
      out.push(`<line x1="${x}" y1="${top}" x2="${x}" y2="${bottom}" stroke="${GRID}" stroke-width="1"/>`, text(x, bottom + 16, `${tick * 100}%`, { size: 11, fill: MUTED, anchor: 'middle' }));
    }
    panel.rows.forEach((row, r) => {
      const y = top + r * rowHeight + ROW_PAD / 2;
      const block = rowHeight - ROW_PAD;
      out.push(text(plot - 10, y + block / 2 + 4, row.name, { anchor: 'end' }));
      row.values.forEach((v, s) => {
        const by = y + s * (BAR + GAP);
        if (v === null) {
          out.push(text(plot + 6, by + 12, 'n/a', { size: 11, fill: MUTED }));
          return;
        }
        const w = Math.max(0, Math.min(1, v)) * PLOT;
        // Rounded at the data end only; the baseline stays square.
        const k = Math.min(4, w / 2);
        if (w > 0) out.push(`<path d="M${plot} ${by}h${(w - k).toFixed(1)}a${k} ${k} 0 0 1 ${k} ${k}v${BAR - 2 * k}a${k} ${k} 0 0 1 -${k} ${k}h-${(w - k).toFixed(1)}z" fill="${SERIES[s]}"/>`);
      });
      if (row.target !== null) {
        const x = plot + row.target * PLOT;
        out.push(`<line x1="${x}" y1="${y - 5}" x2="${x}" y2="${y + block + 5}" stroke="${MUTED}" stroke-width="1.5" stroke-dasharray="6 4"/>`);
      }
      // Values last, on a patch of background, so neither a grid line nor the target runs through them.
      row.values.forEach((v, s) => {
        if (v === null) return;
        const x = plot + Math.min(1, v) * PLOT + 5;
        const by = y + s * (BAR + GAP);
        const label = pct(v);
        out.push(`<rect x="${x - 2}" y="${by + 1}" width="${label.length * 6.4 + 3}" height="${BAR - 2}" fill="#ffffff"/>`, text(x, by + 12, label, { size: 11 }));
      });
    });
  });
  out.push('</svg>');
  return `${out.join('\n')}\n`;
}
