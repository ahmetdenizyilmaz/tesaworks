import type { Story } from './story';

const inks = ['#b8f36b', '#a8c5ff', '#ffae82', '#dac1ff', '#69e0cf'];
const escape = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const text = (x: number, y: number, s: string, size: number, fill = '#eff5ed', extra = '') =>
  '<text x="' +
  x +
  '" y="' +
  y +
  '" font-size="' +
  size +
  '" fill="' +
  fill +
  '" ' +
  extra +
  '>' +
  escape(s) +
  '</text>';
function lines(value: string, limit: number) {
  const out: string[] = [];
  let row = '';
  for (const word of value.split(/\s+/)) {
    if (row && row.length + word.length + 1 > limit) {
      out.push(row);
      row = '';
    }
    row += (row ? ' ' : '') + word;
  }
  if (row) out.push(row);
  return out;
}
export function slideSvg(story: Story, index: number): string {
  const s = story.slides[index],
    wide = story.aspect === '16:9';
  const w = wide ? 960 : 540,
    h = wide ? 540 : 960,
    p = wide ? 44 : 34,
    accent = inks[index % inks.length];
  const gx = wide ? 506 : p,
    gy = wide ? 119 : 408,
    gw = wide ? w - gx - p : w - p * 2,
    gh = wide ? 299 : 394;
  const counter = String(index + 1).padStart(2, '0') + ' / ' + String(story.slides.length).padStart(2, '0');
  const parts = [
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' +
      w +
      ' ' +
      h +
      '" width="' +
      w +
      '" height="' +
      h +
      '" font-family="Segoe UI, Arial, sans-serif">',
    '<rect width="100%" height="100%" fill="#101d24"/>',
    '<path d="M' +
      p +
      ' 78 H' +
      (w - p) +
      ' M' +
      p +
      ' ' +
      (h - 66) +
      ' H' +
      (w - p) +
      '" stroke="#52636a" stroke-width="1"/>',
    '<circle cx="' + (p + 7) + '" cy="45" r="7" fill="' + accent + '"/>',
    text(p + 23, 51, 'Agentic Coding Wrapped', 20, '#f2f3e9', 'font-weight="650"'),
    text(w - p, 51, counter, 15, '#c3cfcd', 'text-anchor="end"'),
    text(p, wide ? 155 : 143, s.title, 22, accent, 'font-weight="600"'),
  ];
  const valueLines = lines(s.value, wide ? 16 : 20),
    box = wide ? gx - p - 28 : w - 2 * p;
  const font = Math.min(
    wide ? 72 : 66,
    Math.max(17, box / (Math.max(1, ...valueLines.map((v) => Array.from(v).length)) * 0.62)),
  );
  let baseline = wide ? 242 : 231;
  for (const line of valueLines.slice(0, 2)) {
    parts.push(text(p, baseline, line, font, '#f2f3e9', 'font-family="Georgia, serif" font-weight="bold"'));
    baseline += font;
  }
  baseline += 6;
  for (const line of lines(s.detail, wide ? 39 : 47)) {
    parts.push(text(p, baseline, line, 18, '#beccce'));
    baseline += 25;
  }
  const max = Math.max(1, ...s.rows.map((r) => r.n));
  if (s.chart === 'bars') {
    const step = Math.min(68, gh / Math.max(s.rows.length, 1));
    s.rows.forEach((r, i) => {
      const y = gy + 13 + i * step;
      const label =
        Array.from(r.label).length > 32 ? Array.from(r.label).slice(0, 30).join('') + '…' : r.label;
      parts.push(
        text(gx, y + 12, label, 16),
        text(gx + gw, y + 12, r.display ?? String(r.n), 16, accent, 'text-anchor="end"'),
        '<rect x="' + gx + '" y="' + (y + 24) + '" width="' + gw + '" height="9" rx="4" fill="#34434c"/>',
        '<rect x="' +
          gx +
          '" y="' +
          (y + 24) +
          '" width="' +
          (gw * r.n) / max +
          '" height="9" rx="4" fill="' +
          inks[i % inks.length] +
          '"/>',
      );
    });
  } else if (s.chart === 'hours') {
    s.rows.forEach((r, i) => {
      const step = gw / 24,
        bh = ((gh - 50) * r.n) / max,
        x = gx + i * step,
        y = gy + gh - 30;
      parts.push(
        '<rect x="' +
          x +
          '" y="' +
          (y - bh) +
          '" width="' +
          (step - 3) +
          '" height="' +
          Math.max(1, bh) +
          '" fill="' +
          (r.n === max ? accent : '#5e8792') +
          '"/>',
      );
      if (i % 6 === 0 || i === 23) parts.push(text(x, y + 24, r.label.padStart(2, '0'), 13, '#acbfbe'));
    });
  } else if (s.chart === 'bubbles') {
    const cols = s.rows.length <= 4 ? 2 : 4,
      rows = Math.ceil(s.rows.length / cols);
    s.rows.forEach((r, i) => {
      const cw = gw / cols,
        ch = gh / rows,
        cx = gx + cw * ((i % cols) + 0.5),
        cy = gy + ch * (Math.floor(i / cols) + 0.44);
      parts.push(
        '<circle cx="' +
          cx +
          '" cy="' +
          cy +
          '" r="' +
          Math.sqrt(r.n / max) * Math.min(cw * 0.43, ch * 0.34) +
          '" fill="' +
          inks[i % inks.length] +
          '"/>',
        text(cx, gy + ch * (Math.floor(i / cols) + 0.93), r.label, 15, '#e1eae4', 'text-anchor="middle"'),
      );
    });
  } else if (s.chart === 'flow') {
    const pos = s.rows.map((r, i) => {
      const a = (2 * Math.PI * i) / s.rows.length - Math.PI / 2;
      return {
        x: gx + gw * (0.5 + 0.39 * Math.cos(a)),
        y: gy + gh * (0.5 + 0.39 * Math.sin(a)),
        radius: 13 + 9 * Math.sqrt(r.n / max),
      };
    });
    parts.push(
      '<defs><marker id="arrow" markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto" markerUnits="userSpaceOnUse"><path d="M0 0 L8 4 L0 8" fill="#acc9c2"/></marker></defs>',
    );
    for (const [from, to, n] of s.edges ?? []) {
      const a = pos[from],
        b = pos[to];
      if (!a || !b) continue;
      if (from === to) {
        parts.push(
          '<circle cx="' +
            (a.x + a.radius) +
            '" cy="' +
            (a.y - a.radius) +
            '" r="10" fill="none" stroke="#93b2b0"/>',
        );
        continue;
      }
      const dx = b.x - a.x,
        dy = b.y - a.y,
        len = Math.hypot(dx, dy),
        ux = dx / len,
        uy = dy / len;
      parts.push(
        '<path d="M' +
          (a.x + ux * a.radius - uy * 3) +
          ' ' +
          (a.y + uy * a.radius + ux * 3) +
          ' L' +
          (b.x - ux * (b.radius + 2) - uy * 3) +
          ' ' +
          (b.y - uy * (b.radius + 2) + ux * 3) +
          '" stroke="#93b2b0" stroke-width="' +
          Math.min(5, 1 + Math.log1p(n) / 2) +
          '" marker-end="url(#arrow)"/>',
      );
    }
    pos.forEach((a, i) =>
      parts.push(
        '<circle cx="' +
          a.x +
          '" cy="' +
          a.y +
          '" r="' +
          a.radius +
          '" fill="' +
          inks[i % inks.length] +
          '"/>',
        text(a.x, a.y + 4, s.rows[i].label, 12, '#15232a', 'text-anchor="middle" font-weight="700"'),
      ),
    );
  } else {
    for (let i = 0; i < 16; i++) {
      const width = gw * (0.92 - i * 0.049);
      parts.push(
        '<ellipse cx="' +
          (gx + gw * 0.5) +
          '" cy="' +
          (gy + gh * (0.37 + i * 0.019)) +
          '" rx="' +
          width / 2 +
          '" ry="' +
          width * 0.17 +
          '" fill="none" stroke="' +
          accent +
          '" opacity="' +
          (0.34 + i * 0.035) +
          '" stroke-width="2"/>',
      );
    }
  }
  parts.push(
    text(p, h - 30, story.period, 15, '#c0cfcb'),
    text(w - p, h - 30, 'TesaWorks', 16, '#bdcfc8', 'text-anchor="end"'),
    '</svg>',
  );
  return parts.join('');
}
