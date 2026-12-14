import type { Slide } from './story';

type Point = { x: number; y: number; radius: number };
const layouts = new WeakMap<Slide, Point[]>();

// Place the strongest relationships together, then settle the bubbles once
// per slide. A fixed seed keeps preview, HTML and every video frame identical.
export function networkLayout(slide: Slide): Point[] {
  const cached = layouts.get(slide);
  if (cached) return cached;
  const { rows, edges = [] } = slide;
  if (!rows.length) return [];
  const peak = Math.max(1, ...rows.map(row => row.n));
  const adjacent = rows.map(() => new Map<number, number>());
  for (const [a, b, count] of edges) {
    if (!adjacent[a] || !adjacent[b] || a === b) continue;
    const weight = (adjacent[a].get(b) ?? 0) + count;
    adjacent[a].set(b, weight);
    adjacent[b].set(a, weight);
  }
  const points: Point[] = [];
  let group = 0;
  const component: number[] = [];
  function place(i: number, x: number, y: number) {
    if (points[i]) return;
    component[i] = group;
    const radius = 12 + 29 * Math.sqrt(rows[i].n / peak);
    points[i] = { x, y, radius };
    const neighbors = [...adjacent[i]].sort((a, b) => b[1] - a[1]);
    for (const [j] of neighbors) {
      const angle = (j + 1) * 2.39996;
      place(j, x + 53 * Math.cos(angle), y + 53 * Math.sin(angle));
    }
  }
  rows.forEach((_, i) => {
    if (points[i]) return;
    const angle = group * 2.39996, distance = 71 * Math.sqrt(group);
    place(i, distance * Math.cos(angle), distance * Math.sin(angle));
    group++;
  });

  function separate(a: Point, b: Point, gap: number, strength: number, attract = false) {
    const dx = b.x - a.x, dy = b.y - a.y;
    const distance = Math.sqrt(dx * dx + dy * dy) || .001;
    const delta = a.radius + b.radius + gap - distance;
    if (delta < 0 && !attract) return;
    const amount = .5 * strength * delta / distance;
    a.x -= dx * amount;
    a.y -= dy * amount;
    b.x += dx * amount;
    b.y += dy * amount;
  }
  for (let step = 0; step < 180; step++) {
    const cooling = Math.max(0, 1 - step / 155);
    for (let i = 0; i < points.length; i++) {
      const p = points[i];
      p.x *= 1 - .016 * cooling;
      p.y *= 1 - .016 * cooling;
      for (const [j, weight] of adjacent[i]) {
        if (j > i) separate(p, points[j], 24, (.3 + .1 * Math.log1p(weight)) * cooling, true);
      }
    }
    for (let i = 0; i < points.length; i++) {
      for (let j = 0; j < i; j++) {
        const gap = component[i] !== component[j] ? 11 : adjacent[i].has(j) ? 19 : 7;
        separate(points[i], points[j], gap, .9);
      }
    }
  }
  const left = Math.min(...points.map(p => p.x - p.radius));
  const top = Math.min(...points.map(p => p.y - p.radius));
  const width = Math.max(...points.map(p => p.x + p.radius)) - left;
  const height = Math.max(...points.map(p => p.y + p.radius)) - top;
  const scale = 390 / Math.max(width, height);
  for (const p of points) {
    p.x = (p.x - left - width / 2) * scale;
    p.y = (p.y - top - height / 2) * scale;
    p.radius *= scale;
  }
  layouts.set(slide, points);
  return points;
}
