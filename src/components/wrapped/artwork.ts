import providerIcons from '../../content/office-provider-icons.json';
import openCodeIcon from '../../assets/opencode-icon.svg?raw';
import ollamaIcon from '../../assets/ollama-icon.svg?raw';
import { networkLayout } from './network';
import type { Slide, Story } from './story';

// Each chapter uses a different pair of paper and ink colors. Labels use ink
// on paper, including on the first and last cards shared as still images.
const palettes = {
  intro: ['#d3ff54', '#192039', '#ff6435', '#ac92ff', '#fff7df'],
  messages: ['#211846', '#fff6de', '#ff7350', '#d8ff58', '#bda2ff'],
  tokens: ['#ff906e', '#261734', '#f4ff94', '#7752ea', '#fff6da'],
  models: ['#a99aff', '#17112f', '#faff8a', '#ff6a49', '#faf2e0'],
  rhythm: ['#121d39', '#e6f5ff', '#ffe462', '#678cff', '#ff906e'],
  bubbles: ['#a1f2dc', '#142f3e', '#ff7654', '#9581ff', '#fff884'],
  handoffs: ['#ffb1d6', '#251433', '#ee6347', '#9a82f6', '#bcff78'],
  finale: ['#201942', '#f8f3e8', '#caff5b', '#ff7250', '#ae91ff'],
} as const;
const loop = (n: number, draw: (i: number) => string) => Array.from({ length: n }, (_, i) => draw(i)).join('');
const circle = (x: number, y: number, radius: number, fill: string) =>
  `<circle cx="${x}" cy="${y}" r="${radius}" fill="${fill}"/>`;
const rect = (x: number, y: number, w: number, h: number, fill: string, radius = 0) =>
  `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${radius}" fill="${fill}"/>`;
const star = (x: number, y: number, scale: number, fill: string) =>
  `<path transform="translate(${x} ${y}) scale(${scale})" fill="${fill}" d="M0-1Q.08-.08 1 0Q.08.08 0 1Q-.08.08-1 0Q-.08-.08 0-1Z"/>`;
const escape = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const family = 'Segoe UI, Arial, sans-serif';
function text(x: number, y: number, value: string, size: number, fill: string, weight = 600, anchor = 'start') {
  return `<text x="${x}" y="${y}" font-size="${size}" font-weight="${weight}" fill="${fill}" text-anchor="${anchor}">${escape(value)}</text>`;
}

let context: CanvasRenderingContext2D | null | undefined;
function widthOf(value: string, size: number, weight = 400) {
  if (typeof document !== 'undefined') context ??= document.createElement('canvas').getContext('2d');
  if (!context) return Array.from(value).length * size * 0.6;
  context.font = `${weight} ${size}px ${family}`;
  return context.measureText(value).width;
}

function fit(value: string, width: number, size: number, weight = 400) {
  if (widthOf(value, size, weight) <= width) return value;
  let visible = '';
  for (const char of value) {
    if (widthOf(visible + char + '…', size, weight) > width) break;
    visible += char;
  }
  return visible + '…';
}

function lines(value: string, width: number, size: number, weight = 400) {
  const out: string[] = [];
  let row = '';
  for (const word of value.split(/\s+/)) {
    if (row && widthOf(row + ' ' + word, size, weight) > width) {
      out.push(row);
      row = '';
    }
    row += (row ? ' ' : '') + word;
  }
  if (row) out.push(row);
  return out;
}
function rosette(ink: string, paper: string, a: string, b: string, c: string, variant: number) {
  const petals = 12 + (variant % 3) * 3;
  const ring = (scale: number, color: string, offset: number) => `<g transform="scale(${scale}) rotate(${offset})">` +
    loop(petals, i => `<path d="M-10 18 C-128 -140 -25 -258 43 -173 Q89 -98 0 0Z"
      transform="rotate(${i * 360 / petals})" fill="${color}" stroke="${paper}" stroke-width="2.5"/>`) + '</g>';
  return ring(1, ink, -12) + ring(.86, a, 0) + ring(.62, b, 12) + circle(0, 0, 72, ink) +
    `<path d="M-35 -23L-10 0L-35 23M7 22H37" fill="none" stroke="${c}" stroke-width="12"/>` +
    star(150, -148, 39, ink) + star(-170, 137, 25, ink);
}

// Inline local vectors so exported stories work offline, including SVG images
// rasterized by WebView2 for PNG and video. No log values become SVG markup.
const marks = {
  ...providerIcons,
  ollama: ollamaIcon,
  opencode: openCodeIcon,
  gemini: '<svg viewBox="0 0 28 28"><path d="M14 0C14 7.73 20.27 14 28 14C20.27 14 14 20.27 14 28C14 20.27 7.73 14 0 14C7.73 14 14 7.73 14 0Z"/></svg>',
  chat: '<svg viewBox="0 0 24 24"><path fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" d="M3 3H21V17H10L3 22Z"/></svg>',
};

type Row = Slide['rows'][number];
function modelMark(row: Row, x: number, y: number, size: number, color: string, background: string) {
  const icon = row.icon ?? 'chat';
  const [, width, height] = /viewBox="0 0 (\d+) (\d+)"/.exec(marks[icon])!;
  const scale = size / Math.max(+width, +height);
  const vector = marks[icon]
    .replace(/^<svg.*?viewBox="[^"]+"/, '<g')
    .replace('</svg>', '</g>')
    .replace(/#f5f3e9|#c5cad6|currentColor/g, color)
    .replaceAll('#1a1a2e', background)
    .replace('fill="white"', 'fill="' + color + '"');
  return `<g data-icon="${icon}" fill="${color}" transform="translate(${x} ${y}) scale(${scale}) translate(${-width / 2} ${-height / 2})">` +
    `<title>${escape(row.label)} · ${escape(row.display ?? String(row.n))}</title>${vector}</g>`;
}

function modelBubble(row: Row, x: number, y: number, r: number, colors: string[], paper: string) {
  const [coral, violet, accent, ink] = colors;
  const fill = row.icon === 'claude' ? coral : row.icon === 'codex' ? ink
    : row.icon === 'gemini' ? violet : accent;
  return circle(x, y, r, fill) + modelMark(row, x, y, r * 1.17, fill === colors[3] ? paper : colors[3], fill);
}

// Position the large bubbles first and find the closest free position for
// each smaller chat. A minimum radius leaves space for each icon.
function bubbleArt(slide: Slide, colors: string[], paper: string) {
  const rows = slide.rows.slice(0, 12).filter(r => Number.isFinite(r.n) && r.n >= 0);
  const total = Math.max(1, rows.reduce((sum, r) => sum + r.n, 0));
  const placed: { x: number; y: number; radius: number }[] = [];
  for (const row of rows) {
    const radius = Math.sqrt(23 ** 2 + 152 ** 2 * (row.n / total));
    for (let i = 0; i < 6000; i++) {
      const angle = i * 2.39996;
      const x = Math.sqrt(i) * 6 * Math.cos(angle);
      const y = Math.sqrt(i) * 6 * Math.sin(angle);
      if (placed.every(p => Math.hypot(p.x - x, p.y - y) >= radius + p.radius + 5)) {
        placed.push({ x, y, radius });
        break;
      }
    }
  }
  if (!placed.length) return '';
  const minX = Math.min(...placed.map(p => p.x - p.radius));
  const minY = Math.min(...placed.map(p => p.y - p.radius));
  const width = Math.max(...placed.map(p => p.x + p.radius)) - minX;
  const height = Math.max(...placed.map(p => p.y + p.radius)) - minY;
  const scale = 393 / Math.max(width, height);
  return placed.map((p, i) => {
    const x = (p.x - minX - width / 2) * scale, y = (p.y - minY - height / 2) * scale;
    const r = p.radius * scale;
    return modelBubble(rows[i], x, y, r, colors, paper);
  }).join('');
}

// Coordinates in the illustration are relative to the center of a 400×400 box.
function illustration(slide: Slide, palette: readonly string[], index: number) {
  const [paper, ink, a, b, c] = palette;
  const colors = [a, b, c, ink];
  const rows = slide.rows;
  const max = Math.max(1, ...rows.map(r => r.n));
  if (slide.id === 'finale') {
    const step = 92, start = -(step * rows.length) / 2;
    return loop(rows.length, i => {
      const y = start + i * step;
      const item = rows[i];
      return rect(-191, y, 382, 1, '#756897') + text(-190, y + 26, item.label, 17, ink) +
        text(-190, y + 71, fit(item.display ?? '', 376, 35, 700), 35, colors[i], 700);
    }) + rect(-191, -start, 382, 1, '#756897');
  }
  if (slide.id === 'streak') {
    return `<g transform="rotate(-7)">` + rect(-160, -153, 320, 306, ink, 36) +
      rect(-136, -84, 272, 214, paper, 20) +
      loop(3, i => rect(-101 + 87 * i, -180, 28, 68, a, 14)) +
      loop(20, i => circle(-100 + i % 5 * 50, -52 + Math.floor(i / 5) * 50, 17, i < 13 ? ink : b)) +
      '</g>' + star(144, 101, 59, a) + star(89, 167, 25, ink);
  }
  if (slide.id === 'prompt' || slide.id === 'file') {
    const file = slide.id === 'file';
    return `<g transform="rotate(-10)">` + rect(-91, -173, 246, 304, b, 20) +
      rect(-133, -139, 246, 304, ink, 20) + rect(-101, -101, 91, 25, a, 7) +
      loop(6, i => rect(-101, -45 + 30 * i, [187, 125, 163, 64, 178, 113][i], 11, paper, 6)) +
      '</g>' + (file ? star(122, 91, 65, c) :
        `<g transform="rotate(22 122 50)">${rect(88, -48, 52, 175, a, 8)}<path d="M88 125H140L114 172Z" fill="${b}"/></g>`);
  }
  if (slide.id === 'price' || slide.id === 'replay') {
    const symbol = slide.id === 'price'
      ? `<path d="M44-58C-63-105-89-17 0 0S63 103-44 62M0-95V97" stroke-width="20"/>`
      : `<path d="M-76-15A78 78 0 1 1-52 59M-88-78L-76-15L-16-42" stroke-width="19"/>`;
    return circle(14, 21, 154, b) + circle(0, 0, 154, ink) + circle(0, 0, 127, a) +
      `<g stroke="${ink}" stroke-linecap="round" stroke-linejoin="round" fill="none">${symbol}</g>` +
      star(-134, 112, 53, c) + star(127, -119, 45, ink);
  }
  if (!rows.length) return rosette(ink, paper, a, b, c, index);
  if (slide.id === 'messages') {
    const n = Math.min(3, rows.length);
    const bubbles = loop(n, i => {
      const y = -10 + i * 65 - (n - 1) * 32;
      const x = i % 2 ? -176 : -145;
      return rect(x, y, 316, 55, colors[i], 27) +
        text(x + 21, y + 35, fit(rows[i].label, 176, 21, 700), 21, paper, 700) +
        text(x + 292, y + 35, rows[i].display!, 19, paper, 700, 'end');
    });
    return `<g transform="rotate(-8)">${rect(-183, -181, 358, 303, '#503b93', 77)}
      <path d="M-110 100V193L-13 100" fill="#503b93"/>
      ${loop(3, i => circle(-102 + i * 50, -119, 15, colors[i]))}</g>` +
      star(154, -139, 43, b) + bubbles;
  }
  if (slide.id === 'tokens') {
    const total = Math.max(1, rows.reduce((sum, r) => sum + r.n, 0));
    let angle = 0;
    return rows.map((row, i) => {
      const portion = row.n / total;
      const d = `<circle cx="0" cy="-70" r="102" fill="none" pathLength="100" stroke="${colors[i]}"
        stroke-width="54" stroke-dasharray="${portion * 100} 100" transform="rotate(${angle - 90} 0 -70)"/>`;
      angle += portion * 360;
      const y = 92 + 32 * i;
      return d + circle(-174, y - 6, 9, colors[i]) + text(-150, y, row.label, 18, ink) +
        text(181, y, row.display!, 19, ink, 700, 'end');
    }).join('') + star(0, -70, 55, ink);
  }
  if (slide.chart === 'hours') {
    const peak = rows.findIndex(row => row.n === max);
    return loop(24, i => {
      const length = 12 + 90 * Math.sqrt(rows[i].n / max);
      return `<g transform="rotate(${i * 15})">${rect(-8, -75 - length, 16, length, i === peak ? a : b, 8)}</g>`;
    }) + circle(0, 0, 61, ink) +
      `<path d="M0 0V-43" stroke="${paper}" stroke-width="8" stroke-linecap="round" transform="rotate(${Math.max(0, peak) * 15})"/>` +
      circle(0, 0, 9, paper) + text(0, -184, '00', 16, ink, 700, 'middle') +
      text(0, 198, '12', 16, ink, 700, 'middle') + text(-190, 6, '18', 16, ink, 700, 'middle') +
      text(190, 6, '06', 16, ink, 700, 'middle');
  }
  if (slide.chart === 'bubbles') return bubbleArt(slide, colors, paper);
  if (slide.chart === 'flow') {
    const pos = networkLayout(slide);
    const edges = slide.edges ?? [];
    const directions = new Set(edges.map(([a, b]) => a * pos.length + b));
    const arrow = 'arrow-' + index;
    const unit = Math.min(1.5, 6 / Math.sqrt(rows.length), ...pos.map(p => p.radius / 5));
    const links = edges.map(([from, to, n]) => {
      const src = pos[from], dest = pos[to];
      if (!src || !dest || n < 1) return '';
      if (from === to) {
        const radius = src.radius * .42;
        return `<circle cx="${src.x}" cy="${src.y - src.radius}" r="${radius}" fill="none" stroke="${ink}" stroke-width="${2 * unit}"/>`;
      }
      const dx = dest.x - src.x, dy = dest.y - src.y, len = Math.hypot(dx, dy);
      const ux = dx / len, uy = dy / len;
      const offset = directions.has(to * pos.length + from) ? 3.6 * unit : 0;
      const start = Math.sqrt(src.radius ** 2 - offset ** 2);
      const end = Math.sqrt(dest.radius ** 2 - offset ** 2) + unit;
      const weight = unit * (1.35 + Math.min(2.7, .55 * Math.log1p(n)));
      return `<path d="M${src.x + ux * start - uy * offset} ${src.y + uy * start + ux * offset} L${dest.x - ux * end - uy * offset} ${dest.y - uy * end + ux * offset}" stroke="${ink}" stroke-width="${weight}" marker-end="url(#${arrow})"><title>${n}</title></path>`;
    }).join('');
    return `<defs><marker id="${arrow}" markerWidth="${8 * unit}" markerHeight="${6 * unit}" refX="8" refY="3" viewBox="0 0 8 6" orient="auto" markerUnits="userSpaceOnUse"><path d="M0 0 L8 3 L0 6Z" fill="${ink}"/></marker></defs>` +
      links + pos.map((p, i) => modelBubble(rows[i], p.x, p.y, p.radius, colors, paper)).join('');
  }
  const step = Math.min(82, 377 / rows.length);
  return rows.map((r, i) => {
    const y = step * (i - rows.length / 2);
    const value = r.display ?? String(r.n);
    const inset = r.icon ? 30 : 0;
    const label = fit(r.label, 363 - inset - widthOf(value, 19, 700), 19, 600);
    return (r.icon ? modelMark(r, -180, y + 16, 22, ink, paper) : '') +
      text(-191 + inset, y + 23, label, 19, ink) + text(191, y + 23, value, 19, ink, 700, 'end') +
      `<g opacity=".16">${rect(-191, y + 37, 382, 18, ink, 9)}</g>` +
      rect(-191, y + 37, Math.max(18, 382 * r.n / max), 18, colors[i % 4], 9);
  }).join('');
}

// Render the same three layers in the app, offline player, PNG and video.
// The video encoder moves layers itself because canvas snapshots of animated
// SVG images use the initial frame in some versions of WebView2.
export function slideLayers(story: Story, index: number) {
  const s = story.slides[index];
  const wide = story.aspect === '16:9', w = wide ? 960 : 540, h = wide ? 540 : 960;
  const p = wide ? 44 : 35, box = wide ? 423 : 466;
  const palette = s.id in palettes ? palettes[s.id as keyof typeof palettes]
    : [palettes.bubbles, palettes.tokens, palettes.models, palettes.messages][index % 4];
  const [paper, ink, a, b] = palette;
  const cx = wide ? 713 : 270, cy = wide ? 266 : s.comparison ? 658 : 644;
  const counter = String(index + 1).padStart(2, '0') + ' / ' + String(story.slides.length).padStart(2, '0');
  const svg = (body: string) =>
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" font-family="${family}">${body}</svg>`;
  const logo = loop(3, i => rect(p + i * 7, 46 - i * 5, 5, 8 + i * 5, ink, 2));
  const frame = rect(0, 0, w, h, paper) +
    `<g opacity=".19">${loop(14, i => rect(w - 128 + i * 12, h - 54, 6, 110, ink, 3))}</g>` +
    logo + text(p + 31, 53, 'Agentic Coding Wrapped', 20, ink, 700) +
    text(w - p, 53, counter, 17, ink, 600, 'end') +
    text(p, h - 32, story.period, 16, ink) +
    text(w - p - 90, h - 32, 'TesaWorks', 17, ink, 700, 'end');
  const hero = s.id === 'intro' || s.id === 'finale';
  const art = `<g transform="translate(${cx} ${cy}) scale(${wide ? .95 : 1.04})">${illustration(s, palette, index)}</g>`;
  const titleWidth = Math.ceil(widthOf(s.title, 16, 700)) + 32;
  const top = wide ? 110 : 95;
  const badge = rect(p, top, titleWidth, 33, ink, 17) + text(p + 16, top + 22, s.title, 16, paper, 700);
  const headline = text(p, top + 80, s.headline, Math.min(28, 28 * box / widthOf(s.headline, 28, 600)), ink);
  const data = s.value;
  let font = hero ? 106 : s.comparison ? 82 : 96;
  // Prefer a single bold number or model name. Split only at word
  // boundaries, then ellipsize exceptionally long machine identifiers.
  while (font > 47 && widthOf(data, font, 700) > box) font -= 2;
  const split = widthOf(data, font, 700) > box && data.includes(' ');
  if (split) font = 54;
  let valueLines = lines(data, box, font, 700);
  while (font > 26 && (valueLines.length > 2 || valueLines.some(line => widthOf(line, font, 700) > box))) {
    font -= 2;
    valueLines = lines(data, box, font, 700);
  }
  if (valueLines.length > 2) valueLines = [valueLines[0], valueLines.slice(1).join(' ')];
  const baseline = top + 106 + font;
  const leading = Math.ceil(font * 1.35);
  const value = valueLines.map((line, i) => text(p, baseline + i * leading, fit(line, box, font, 700), font, ink, 700)).join('');
  const captionY = baseline + (valueLines.length - 1) * leading + Math.max(47, font * .53);
  const detail = s.comparison
    ? text(p, captionY, s.detail, Math.min(20, 20 * box / widthOf(s.detail, 20)), ink, 400)
    : lines(s.detail, box, 20).map((line, i) => text(p, captionY + i * 28, line, 20, ink, 400)).join('');
  let comparison = '';
  if (s.comparison) {
    const { percentile, rate } = s.comparison;
    const y = captionY + 24;
    const labelWidth = box - 48 - widthOf(rate, 17, 600);
    comparison = rect(p, y, box, 50, ink, 14) +
      text(p + 16, y + 33, percentile, Math.min(22, 22 * labelWidth / widthOf(percentile, 22, 700)), a, 700) +
      text(p + box - 16, y + 31, rate, 17, paper, 600, 'end');
  }
  const motif = s.id === 'finale' ?
    star(wide ? 410 : 425, top + 37, 43, a) + star(wide ? 452 : 467, top + 12, 16, b) : '';
  return { svg, w, h, cx, cy, frame, art, copy: badge + headline + value + detail + comparison + motif };
}

export function slideSvg(story: Story, index: number) {
  const { svg, cx, cy, frame, art, copy } = slideLayers(story, index);
  return svg(frame + `<g class="cw-art" style="transform-origin:${cx}px ${cy}px">${art}</g><g class="cw-copy">${copy}</g>`);
}
