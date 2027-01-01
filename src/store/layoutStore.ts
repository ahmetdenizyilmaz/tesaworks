import { create } from 'zustand';
import { notify } from '../lib/toast';
import type { PanelRect, LayoutConfig, SnapZone, StealFraction } from '../types/session';
import { usePanelLockStore } from './panelLockStore';

// ─── Panel Type ──────────────────────────────────────────────────────────────

export type PanelType = 'terminal' | 'computer' | 'llm' | 'widget' | 'group' | 'plugin' | 'remote';

// ─── Panel Limit ─────────────────────────────────────────────────────────────

export const MAX_PANELS = 12;

/** Check BEFORE creating an instance. Creation is two steps (addInstance,
 *  then addPanel) — if only addPanel refuses, the instance is already in the
 *  store with no tab and lives on invisibly. That is where the orphan pile
 *  came from. */
export function canAddPanel(): boolean {
  return useLayoutStore.getState().tabOrder.length < MAX_PANELS;
}

export function notifyPanelLimit() {
  notify(`Panel limit reached (${MAX_PANELS}). Close a panel first.`);
}

// ─── Sidebar Drag State (module-level, shared between Sidebar & MosaicLayout)
// Anchored to globalThis so it survives Vite HMR module re-evaluation

export const sidebarDragState: {
  kind: string | null;
  startX: number;
  startY: number;
  started: boolean;
  currentSnap: SnapZone | null;
  dragCompleted: boolean;
} = (globalThis as any).__sidebarDragState ??= {
  kind: null,
  startX: 0,
  startY: 0,
  started: false,
  currentSnap: null,
  dragCompleted: false,
};

// ─── Helper: Focus Axis Algorithm ───────────────────────────────────────────

export function focusAxis(
  n: number,
  focusIdx: number,
  stealFraction: number = 0.5,
): number[] {
  if (n <= 0) return [];
  if (n === 1) return [100];

  const base = 100 / n;
  if (focusIdx < 0 || focusIdx >= n) {
    return Array(n).fill(base);
  }

  const result: number[] = new Array(n);
  let taken = 0;
  for (let i = 0; i < n; i++) {
    if (i === focusIdx) continue;
    const give = base * stealFraction;
    result[i] = base - give;
    taken += give;
  }
  result[focusIdx] = base + taken;
  return result;
}

// ─── Compute Rects ──────────────────────────────────────────────────────────

/** Normalize saved per-slot sidebar fractions to n slots summing to 100.
 *  Empty/missing/degenerate input falls back to equal heights; every slot is
 *  floored at 5% so none can collapse invisible. */
export function normalizeSideFractions(
  fractions: number[] | undefined | null,
  n: number,
): number[] {
  if (n <= 0) return [];
  const equal = Array(n).fill(100 / n);
  if (!fractions || fractions.length === 0) return equal;
  const take = fractions
    .slice(0, n)
    .map((f) => (Number.isFinite(f) && f > 0 ? f : 1 / n));
  while (take.length < n) take.push(1 / n);
  const sum = take.reduce((a, b) => a + b, 0);
  if (sum <= 0) return equal;
  const floored = take.map((f) => Math.max(5, (f / sum) * 100));
  const fsum = floored.reduce((a, b) => a + b, 0);
  return floored.map((p) => (p / fsum) * 100);
}

function normalizeMainWidth(width: number | undefined): number {
  return typeof width === 'number' && Number.isFinite(width)
    ? Math.max(10, Math.min(90, width))
    : 80;
}

/** IDs in the unrotated physical slots (main, sidebar top-down, overflow).
 * Mirroring the geometry also reverses its winding, so reverse the small
 * panel assignments to keep panelOrder clockwise in every orientation. */
function mainSlotOrder(config: LayoutConfig): string[] {
  const order = config.panelOrder;
  return config.direction === 'top' || config.direction === 'right'
    ? [order[0], ...order.slice(1).reverse()] : order;
}

/** Older top/right snapshots used counterclockwise panelOrder. Preserve
 * their exact rectangles and dividers, but read that saved ring clockwise
 * before the next focus action. Already corrected snapshots are unchanged. */
export function restoreClockwiseOrder(config: LayoutConfig, rects: Map<string, PanelRect>): LayoutConfig {
  if ((config.type !== 'main' && config.type !== 'grid')
    || (config.direction !== 'top' && config.direction !== 'right')) return config;
  const points = config.panelOrder.map(id => rects.get(id));
  if (points.some(r => !r)) return config;
  const area = points.reduce((sum, rect, i) => {
    const a = rect!, b = points[(i + 1) % points.length]!;
    return sum + (a.x + a.w / 2) * (b.y + b.h / 2) - (b.x + b.w / 2) * (a.y + a.h / 2);
  }, 0);
  if (area >= 0) return config;
  const panelOrder = [config.panelOrder[0], ...config.panelOrder.slice(1).reverse()];
  return { ...config, panelOrder, ...(config.slotRects ? { slotRects: panelOrder.map(id => rects.get(id)!) } : {}) };
}

export function computeRects(
  config: LayoutConfig,
  focusedId: string | null,
  stealFraction: StealFraction,
  sideFractions?: number[] | null,
): Map<string, PanelRect> {
  const rects = new Map<string, PanelRect>();
  const order = config.panelOrder;
  const n = order.length;

  if (n === 0) return rects;

  if (validSlotRects(config.slotRects, n)) {
    order.forEach((id, i) => rects.set(id, { ...config.slotRects![i] }));
    return rects;
  }

  const focusIdx = focusedId ? order.indexOf(focusedId) : -1;

  switch (config.type) {
    case 'single': {
      rects.set(order[0], { x: 0, y: 0, w: 100, h: 100 });
      break;
    }

    case 'split': {
      const dir = config.direction ?? 'left';
      if (dir === 'top' || dir === 'bottom') {
        // Vertical split (top/bottom)
        const [first, second] = dir === 'top' ? [0, 1] : [1, 0];
        const fIdx = focusIdx === -1 ? -1 : (order[focusIdx] === order[first] ? 0 : 1);
        const sizes = focusAxis(2, fIdx, stealFraction.y);
        rects.set(order[first], { x: 0, y: 0, w: 100, h: sizes[0] });
        rects.set(order[second], { x: 0, y: sizes[0], w: 100, h: sizes[1] });
      } else {
        // Horizontal split (left/right)
        const [first, second] = dir === 'left' ? [0, 1] : [1, 0];
        const fIdx = focusIdx === -1 ? -1 : (order[focusIdx] === order[first] ? 0 : 1);
        const sizes = focusAxis(2, fIdx, stealFraction.x);
        rects.set(order[first], { x: 0, y: 0, w: sizes[0], h: 100 });
        rects.set(order[second], { x: sizes[0], y: 0, w: sizes[1], h: 100 });
      }
      break;
    }

    case 'half-stack': {
      const dir = config.direction ?? 'left';
      const mainId = order[0];
      const stack1Id = order[1];
      const stack2Id = order[2];

      // Determine focus groups
      const mainGroupFocus = focusedId === mainId ? 0 : (focusIdx >= 1 ? 1 : -1);
      const stackFocusIdx = focusedId === stack1Id ? 0 : (focusedId === stack2Id ? 1 : -1);

      if (dir === 'left' || dir === 'right') {
        // Main/stack column split → x, stack row split → y
        const colSizes = focusAxis(2, mainGroupFocus, stealFraction.x);
        const rowSizes = focusAxis(2, stackFocusIdx, stealFraction.y);

        if (dir === 'left') {
          rects.set(mainId, { x: 0, y: 0, w: colSizes[0], h: 100 });
          rects.set(stack1Id, { x: colSizes[0], y: 0, w: colSizes[1], h: rowSizes[0] });
          rects.set(stack2Id, { x: colSizes[0], y: rowSizes[0], w: colSizes[1], h: rowSizes[1] });
        } else {
          rects.set(mainId, { x: colSizes[1], y: 0, w: colSizes[0], h: 100 });
          rects.set(stack1Id, { x: 0, y: 0, w: colSizes[1], h: rowSizes[0] });
          rects.set(stack2Id, { x: 0, y: rowSizes[0], w: colSizes[1], h: rowSizes[1] });
        }
      } else {
        // top or bottom — main/stack row split → y, stack column split → x
        const rowSizes = focusAxis(2, mainGroupFocus, stealFraction.y);
        const colSizes = focusAxis(2, stackFocusIdx, stealFraction.x);

        if (dir === 'top') {
          rects.set(mainId, { x: 0, y: 0, w: 100, h: rowSizes[0] });
          rects.set(stack1Id, { x: 0, y: rowSizes[0], w: colSizes[0], h: rowSizes[1] });
          rects.set(stack2Id, { x: colSizes[0], y: rowSizes[0], w: colSizes[1], h: rowSizes[1] });
        } else {
          rects.set(mainId, { x: 0, y: rowSizes[1], w: 100, h: rowSizes[0] });
          rects.set(stack1Id, { x: 0, y: 0, w: colSizes[0], h: rowSizes[1] });
          rects.set(stack2Id, { x: colSizes[0], y: 0, w: colSizes[1], h: rowSizes[1] });
        }
      }
      break;
    }

    case 'three-col': {
      const sizes = focusAxis(3, focusIdx, stealFraction.x);
      let xOffset = 0;
      for (let i = 0; i < 3 && i < n; i++) {
        rects.set(order[i], { x: xOffset, y: 0, w: sizes[i], h: 100 });
        xOffset += sizes[i];
      }
      break;
    }

    case 'quarter-fill': {
      const dir = config.direction ?? 'top-left';
      // 3 panels: two share a row, one fills the other row
      // order: [corner1, corner2, full-row]

      const p1 = order[0];
      const p2 = order[1];
      const p3 = order[2];

      // Focus for rows
      const topRow = dir.startsWith('top') ? [p1, p2] : [p3];
      const bottomRow = dir.startsWith('top') ? [p3] : [p1, p2];
      const focusedIsTop = focusedId ? topRow.includes(focusedId) : false;
      const focusedIsBottom = focusedId ? bottomRow.includes(focusedId) : false;
      const rowFocusIdx = focusedIsTop ? 0 : (focusedIsBottom ? 1 : -1);
      const rowSizes = focusAxis(2, rowFocusIdx, stealFraction.y);

      // Column split for the pair row
      const pairFocusIdx = focusedId === p1 ? 0 : (focusedId === p2 ? 1 : -1);
      const colSizes = focusAxis(2, pairFocusIdx, stealFraction.x);

      if (dir.startsWith('top')) {
        // top pair, bottom full
        rects.set(p1, {
          x: dir.endsWith('left') ? 0 : colSizes[1],
          y: 0,
          w: colSizes[0],
          h: rowSizes[0],
        });
        rects.set(p2, {
          x: dir.endsWith('left') ? colSizes[0] : 0,
          y: 0,
          w: colSizes[1],
          h: rowSizes[0],
        });
        rects.set(p3, { x: 0, y: rowSizes[0], w: 100, h: rowSizes[1] });
      } else {
        // bottom pair, top full
        rects.set(p3, { x: 0, y: 0, w: 100, h: rowSizes[0] });
        rects.set(p1, {
          x: dir.endsWith('left') ? 0 : colSizes[1],
          y: rowSizes[0],
          w: colSizes[0],
          h: rowSizes[1],
        });
        rects.set(p2, {
          x: dir.endsWith('left') ? colSizes[0] : 0,
          y: rowSizes[0],
          w: colSizes[1],
          h: rowSizes[1],
        });
      }
      break;
    }

    case 'quarters': {
      // 2x2 grid: [TL, TR, BL, BR]
      const colFocus = (() => {
        if (focusIdx === -1) return -1;
        return focusIdx % 2 === 0 ? 0 : 1; // 0,2 = left col; 1,3 = right col
      })();
      const rowFocus = (() => {
        if (focusIdx === -1) return -1;
        return focusIdx < 2 ? 0 : 1; // 0,1 = top; 2,3 = bottom
      })();

      const colSizes = focusAxis(2, colFocus, stealFraction.x);
      const rowSizes = focusAxis(2, rowFocus, stealFraction.y);

      if (n >= 1) rects.set(order[0], { x: 0, y: 0, w: colSizes[0], h: rowSizes[0] });
      if (n >= 2) rects.set(order[1], { x: colSizes[0], y: 0, w: colSizes[1], h: rowSizes[0] });
      if (n >= 3) rects.set(order[2], { x: 0, y: rowSizes[0], w: colSizes[0], h: rowSizes[1] });
      if (n >= 4) rects.set(order[3], { x: colSizes[0], y: rowSizes[0], w: colSizes[1], h: rowSizes[1] });
      break;
    }

    // 'grid' is no longer produced, but saved workspaces still contain it.
    // Render those as 'main' so an old layout doesn't come back as equal cells.
    case 'grid':
    case 'main': {
      // 5+ panels: a saved main/sidebar split, plus an optional bottom strip.
      const mainW = normalizeMainWidth(config.mainWidthPercent);
      const bottomH = 20;
      const MAX_R = 4;

      const slots = mainSlotOrder(config);
      const mainId = slots[0];
      const sideIds = slots.slice(1, 1 + MAX_R);
      const bottomIds = slots.slice(1 + MAX_R);

      const hasBottom = bottomIds.length > 0;
      const mainH = hasBottom ? 100 - bottomH : 100;

      // Main panel (top-left area)
      rects.set(mainId, { x: 0, y: 0, w: mainW, h: mainH });

      // Sidebar panels (stacked vertically on the right, always full
      // height). Heights are per-SLOT: a resized slot keeps its fraction no
      // matter which panel rotates into it on reorder/focus changes.
      const sideFracs = normalizeSideFractions(sideFractions, sideIds.length);
      let sideY = 0;
      sideIds.forEach((id, i) => {
        rects.set(id, { x: mainW, y: sideY, w: 100 - mainW, h: sideFracs[i] });
        sideY += sideFracs[i];
      });

      // Bottom panels (equal widths, spanning only the main area width). They
      // fill from the RIGHT: the sidebar stack runs top to bottom, so panels
      // keep flowing clockwise instead of jumping back to the left edge.
      if (hasBottom) {
        const botW = mainW / bottomIds.length;
        bottomIds.forEach((id, i) => {
          rects.set(id, { x: (bottomIds.length - 1 - i) * botW, y: mainH, w: botW, h: bottomH });
        });
      }
      // Orient the complete layout, retaining every sidebar and overflow slot.
      for (const [id, r] of rects) {
        if (config.direction === 'right') rects.set(id, { ...r, x: 100 - r.x - r.w });
        if (config.direction === 'top') rects.set(id, { x: r.y, y: r.x, w: r.h, h: r.w });
        if (config.direction === 'bottom') rects.set(id, { x: r.y, y: 100 - r.x - r.w, w: r.h, h: r.w });
      }
      break;
    }

  }

  return rects;
}

/** Reject incomplete or corrupt saved geometry instead of hiding or overlapping panels. */
export function validSlotRects(rects: PanelRect[] | undefined, count: number): boolean {
  if (!Array.isArray(rects) || rects.length !== count || !count) return false;
  if (!rects.every(r => r && [r.x, r.y, r.w, r.h].every(Number.isFinite) && r.w > 0 && r.h > 0
    && r.x >= -.001 && r.y >= -.001 && r.x + r.w <= 100.001 && r.y + r.h <= 100.001)) return false;
  if (Math.abs(rects.reduce((sum, r) => sum + r.w * r.h, 0) - 10000) > 1) return false;
  return rects.every((a, i) => rects.slice(i + 1).every(b =>
    Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x) < .001
    || Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y) < .001));
}

/** Reconnect a main layout whose side stack or footer came apart from the main
 * panel, keeping the chosen main size, side heights and footer proportions. */
function reconnectMainSlots(config: LayoutConfig, rects: Map<string, PanelRect>): Map<string, PanelRect> | null {
  const { direction } = config;
  const slots = mainSlotOrder(config);
  // Work in the unrotated (left) orientation; see the end of computeRects.
  const flat = slots.map(id => {
    const r = rects.get(id)!;
    if (direction === 'right') return { ...r, x: 100 - r.x - r.w };
    if (direction === 'top') return { x: r.y, y: r.x, w: r.h, h: r.w };
    if (direction === 'bottom') return { x: 100 - r.y - r.h, y: r.x, w: r.h, h: r.w };
    return { ...r };
  });
  const main = flat[0], footer = flat.slice(5);
  const footerWidth = Math.max(...footer.map(r => r.x + r.w));
  const fixed = flat.map((r, i) => i === 0 ? r
    : i < 5 ? { ...r, x: main.w, w: 100 - main.w }
      : { ...r, x: r.x * main.w / footerWidth, w: r.w * main.w / footerWidth });
  if (!validSlotRects(fixed, slots.length)) return null;
  const byId = new Map(slots.map((id, i) => {
    const r = fixed[i];
    return [id, direction === 'right' ? { ...r, x: 100 - r.x - r.w }
      : direction === 'top' ? { x: r.y, y: r.x, w: r.h, h: r.w }
        : direction === 'bottom' ? { x: r.y, y: 100 - r.x - r.w, w: r.h, h: r.w } : r] as const;
  }));
  return new Map(config.panelOrder.map(id => [id, byId.get(id)!]));
}

/** Return valid geometry untouched. Rebuild geometry with gaps or overlaps from
 * its surviving divider sizes, else from the saved slots or layout settings. */
export function recoverPanelRects(config: LayoutConfig, focusedId: string | null, stealFraction: StealFraction,
  sideFractions: number[] | undefined, rects: Map<string, PanelRect>): Map<string, PanelRect> {
  const order = config.panelOrder, slots = order.map(id => rects.get(id)!);
  if (!order.length || validSlotRects(slots, order.length)) return rects;
  const reconnected = config.type === 'main' && slots.every(Boolean)
    ? reconnectMainSlots(config, rects) : null;
  return reconnected ?? computeRects(config, focusedId, stealFraction, sideFractions);
}

/** Give one slot the larger share of each divider next to it by swapping that
 * divider's proportions (25/75 becomes 75/25). Panels stay where they are. */
function enlargeSlot(slots: PanelRect[], index: number): PanelRect[] {
  const swap = (rects: PanelRect[], start: 'x' | 'y', size: 'w' | 'h') => {
    const target = rects[index], end = target[start] + target[size];
    if (target[size] > 49.999) return rects;
    const cut = target[start] < .001 ? end : end > 99.999 ? target[start] : 0;
    if (!cut) return rects;
    // One monotonic remap of the whole axis, so shared edges stay shared.
    const move = (v: number) => v <= cut ? v * (100 - cut) / cut : 100 - cut + (v - cut) * cut / (100 - cut);
    return rects.map(r => {
      const from = move(r[start]);
      return { ...r, [start]: from, [size]: move(r[start] + r[size]) - from };
    });
  };
  return swap(swap(slots, 'x', 'w'), 'y', 'h');
}

export function computeFocusedLayout(config: LayoutConfig, id: string | null, fraction: StealFraction,
  sideFractions: number[], previousRects: Map<string, PanelRect>, lockedIds: ReadonlySet<string>) {
  const rotates = config.type === 'main' || config.type === 'grid';
  const order = [...config.panelOrder];
  const targetIndex = id ? order.indexOf(id) : -1;
  const hasLocks = order.some(panelId => lockedIds.has(panelId));
  const savedSlots = order.length === 3 && validSlotRects(config.slotRects, 3) ? config.slotRects : undefined;
  const slots = savedSlots ?? order.map(panelId => previousRects.get(panelId)!);
  // A resized three-panel layout keeps its dividers and promotes the selection
  // into its largest slot. Equal-area slots have no large one to promote into.
  if (savedSlots && targetIndex >= 0 && !hasLocks
    && slots.every(r => Math.abs(r.w * r.h - 10000 / 3) < .01)) {
    config = { ...config, slotRects: undefined };
    return { layoutConfig: config, panelRects: computeRects(config, id, fraction, sideFractions) };
  }
  // Resized two- and four-panel layouts keep every panel in place, so the
  // selection grows there instead of staying in the small slot it was left in.
  if (!rotates && !savedSlots && !hasLocks && targetIndex >= 0 && validSlotRects(config.slotRects, order.length)) {
    config = { ...config, slotRects: enlargeSlot(config.slotRects!, targetIndex) };
    return { layoutConfig: config, panelRects: computeRects(config, id, fraction, sideFractions) };
  }
  const fixedSlots = !rotates && (savedSlots !== undefined || (hasLocks && validSlotRects(slots, order.length)));
  if (fixedSlots) config = { ...config, slotRects: slots };
  const mainIndex = rotates ? 0 : slots.reduce((best, rect, i) =>
    rect && rect.w * rect.h > (slots[best]?.w ?? 0) * (slots[best]?.h ?? 0) ? i : best, 0);
  if ((rotates || fixedSlots) && targetIndex >= 0 && targetIndex !== mainIndex) {
    const movable = order.map((panelId, i) => ({ panelId, i })).filter(({ panelId, i }) =>
      i === mainIndex || panelId === id || !lockedIds.has(panelId));
    // Start at the main slot while preserving the existing clockwise ring.
    const start = movable.findIndex(entry => entry.i === mainIndex);
    const ring = [...movable.slice(start), ...movable.slice(0, start)];
    const next = [id!, ...ring.map(entry => entry.panelId).filter(panelId => panelId !== id)];
    ring.forEach((entry, i) => { order[entry.i] = next[i]; });
    config = { ...config, panelOrder: order };
  }
  return { layoutConfig: config, panelRects: computeRects(config, id, fraction, sideFractions) };
}

// ─── Gutter Detection ───────────────────────────────────────────────────────

export interface Gutter {
  axis: 'x' | 'y';
  position: number;
  start: number;
  end: number;
  panelsBefore: string[];
  panelsAfter: string[];
}

export function computeGutters(rects: Map<string, PanelRect>): Gutter[] {
  const gutters: Gutter[] = [];
  const ids = Array.from(rects.keys());
  // These coordinates are percentages, not pixels. A 1% tolerance joined
  // nearby independent dividers and made their resize limits fight each other.
  const TOLERANCE = .0001;

  for (let i = 0; i < ids.length; i++) {
    for (let j = i + 1; j < ids.length; j++) {
      const aId = ids[i];
      const bId = ids[j];
      const a = rects.get(aId)!;
      const b = rects.get(bId)!;

      // Vertical gutter: A's right edge == B's left edge
      if (Math.abs((a.x + a.w) - b.x) < TOLERANCE) {
        const overlapStart = Math.max(a.y, b.y);
        const overlapEnd = Math.min(a.y + a.h, b.y + b.h);
        if (overlapEnd - overlapStart > TOLERANCE) {
          gutters.push({
            axis: 'x',
            position: a.x + a.w,
            start: overlapStart,
            end: overlapEnd,
            panelsBefore: [aId],
            panelsAfter: [bId],
          });
        }
      }
      // Also check reverse
      if (Math.abs((b.x + b.w) - a.x) < TOLERANCE) {
        const overlapStart = Math.max(a.y, b.y);
        const overlapEnd = Math.min(a.y + a.h, b.y + b.h);
        if (overlapEnd - overlapStart > TOLERANCE) {
          gutters.push({
            axis: 'x',
            position: b.x + b.w,
            start: overlapStart,
            end: overlapEnd,
            panelsBefore: [bId],
            panelsAfter: [aId],
          });
        }
      }

      // Horizontal gutter: A's bottom edge == B's top edge
      if (Math.abs((a.y + a.h) - b.y) < TOLERANCE) {
        const overlapStart = Math.max(a.x, b.x);
        const overlapEnd = Math.min(a.x + a.w, b.x + b.w);
        if (overlapEnd - overlapStart > TOLERANCE) {
          gutters.push({
            axis: 'y',
            position: a.y + a.h,
            start: overlapStart,
            end: overlapEnd,
            panelsBefore: [aId],
            panelsAfter: [bId],
          });
        }
      }
      // Reverse
      if (Math.abs((b.y + b.h) - a.y) < TOLERANCE) {
        const overlapStart = Math.max(a.x, b.x);
        const overlapEnd = Math.min(a.x + a.w, b.x + b.w);
        if (overlapEnd - overlapStart > TOLERANCE) {
          gutters.push({
            axis: 'y',
            position: b.y + b.h,
            start: overlapStart,
            end: overlapEnd,
            panelsBefore: [bId],
            panelsAfter: [aId],
          });
        }
      }
    }
  }

  // Merge only connected segments of the same actual edge. Separate rows
  // may happen to align without sharing a divider across the panel between.
  // Collect the whole connected run: float drift reorders segments of one
  // edge, so a late segment can bridge two runs that looked separate.
  const touches = (a: Gutter, b: Gutter) => a.axis === b.axis && Math.abs(a.position - b.position) < TOLERANCE
    && a.start <= b.end + TOLERANCE && a.end >= b.start - TOLERANCE;
  const merged: Gutter[] = [];
  let pending = gutters.sort((a, b) => a.axis.localeCompare(b.axis) || a.position - b.position || a.start - b.start);
  while (pending.length) {
    const run = [pending[0]];
    pending = pending.slice(1);
    for (let i = 0; i < run.length; i++) {
      run.push(...pending.filter(g => touches(run[i], g)));
      pending = pending.filter(g => !run.includes(g));
    }
    merged.push({
      ...run[0],
      start: Math.min(...run.map(g => g.start)),
      end: Math.max(...run.map(g => g.end)),
      panelsBefore: [...new Set(run.flatMap(g => g.panelsBefore))],
      panelsAfter: [...new Set(run.flatMap(g => g.panelsAfter))],
    });
  }

  return merged;
}

// ─── Default Config Selection ───────────────────────────────────────────────

/** Tab order and panel positions are separate: moving a tab must never move a
 * panel. Keep the panels that are already placed, then append the new ones. */
function placedOrder(tabOrder: string[], config?: LayoutConfig | null): string[] {
  const kept = config?.panelOrder.filter(id => tabOrder.includes(id)) ?? [];
  return [...kept, ...tabOrder.filter(id => !kept.includes(id))];
}

export function getDefaultConfig(
  tabOrder: string[],
  focusedId: string | null,
  previousConfig?: LayoutConfig | null,
): LayoutConfig {
  tabOrder = placedOrder(tabOrder, previousConfig);
  const n = tabOrder.length;
  if (n <= 1) {
    return { type: 'single', panelOrder: tabOrder.slice(0, 1) };
  }
  if (n === 2) {
    return { type: 'split', direction: 'left', panelOrder: [...tabOrder] };
  }
  if (n === 3) {
    return { type: 'half-stack', direction: 'left', panelOrder: [...tabOrder] };
  }
  if (n === 4) {
    return { type: 'quarters', panelOrder: [...tabOrder] };
  }
  // 5+: main layout, focused panel promoted to the large slot. The overflow
  // past the four sidebar slots goes to a bottom strip (see the 'main' case in
  // computeRects), so the focused panel keeps its size as the count grows.
  // An equal-cell grid was tried here for 6+ and was wrong: it dropped the
  // main/sidebar arrangement entirely the moment a sixth panel opened.
  const order = [...tabOrder];
  if (focusedId && order.includes(focusedId)) {
    const idx = order.indexOf(focusedId);
    order.splice(idx, 1);
    order.unshift(focusedId);
  }
  return { type: 'main', panelOrder: order, direction: previousConfig?.direction, mainWidthPercent: previousConfig?.mainWidthPercent };
}

// ─── Build Snap Config ──────────────────────────────────────────────────────

export function buildSnapConfig(
  tabOrder: string[],
  snappedId: string,
  zone: SnapZone,
  currentConfig: LayoutConfig | null,
): LayoutConfig {
  const order = placedOrder(tabOrder, currentConfig);
  const others = order.filter((id) => id !== snappedId);
  const n = order.length;
  if (n <= 1) return { type: 'single', panelOrder: [...tabOrder] };

  if (n === 2) {
    const dir = zone === 'center' ? 'left' : zone.includes('-') ? (zone.endsWith('left') ? 'left' : 'right') : zone;
    return {
      type: 'split',
      direction: dir,
      panelOrder: [snappedId, others[0]],
    };
  }

  if (n === 3) {
    if (zone === 'left' || zone === 'right' || zone === 'top' || zone === 'bottom') {
      return {
        type: 'half-stack',
        direction: zone,
        panelOrder: [snappedId, ...others],
      };
    }
    if (zone === 'center') {
      return {
        type: 'three-col',
        panelOrder: [others[0], snappedId, others[1]],
      };
    }
    // corner zones → quarter-fill
    return {
      type: 'quarter-fill',
      direction: zone,
      panelOrder: [snappedId, ...others],
    };
  }

  if (n === 4) {
    // Convert to quarters, swap snappedId to target quadrant
    const existing = [...order];

    const quadrantMap: Record<string, number> = {
      'top-left': 0,
      'top-right': 1,
      'top': 0,
      'bottom-left': 2,
      'bottom-right': 3,
      'bottom': 2,
      'left': 0,
      'right': 1,
      'center': 0,
    };
    const targetIdx = quadrantMap[zone] ?? 0;
    const currentIdx = existing.indexOf(snappedId);

    if (currentIdx !== -1 && currentIdx !== targetIdx) {
      const temp = existing[targetIdx];
      existing[targetIdx] = existing[currentIdx];
      existing[currentIdx] = temp;
    }

    return { type: 'quarters', panelOrder: existing };
  }

  // 5+: main layout with the snapped panel as main
  const direction = zone === 'center' ? currentConfig?.direction ?? 'left' : zone.includes('-') ? (zone.endsWith('left') ? 'left' : 'right') : zone;
  // Staying on the same side keeps every divider where it was dragged.
  const slotRects = currentConfig?.type === 'main' && (currentConfig.direction ?? 'left') === direction
    && currentConfig.panelOrder.length === n ? currentConfig.slotRects : undefined;
  return { type: 'main', direction, panelOrder: [snappedId, ...others], mainWidthPercent: currentConfig?.mainWidthPercent,
    ...(slotRects ? { slotRects } : {}) };
}

/** Shared by the drag preview and commit; the drop selects the moved panel. */
export function computeSnapLayout(tabOrder: string[], snappedId: string, zone: SnapZone, currentConfig: LayoutConfig | null,
  stealFraction: StealFraction, sideFractions?: number[], currentRects?: Map<string, PanelRect>, lockedIds: ReadonlySet<string> = new Set()) {
  // A local drop must respect the same pinned small slots as focus rotation.
  // With pins, swap into an available slot instead of rebuilding the entire
  // layout around the dragged panel (which displaced every locked neighbor).
  if (currentConfig && currentRects && currentConfig.panelOrder.length === tabOrder.length
    && currentConfig.panelOrder.every(id => tabOrder.includes(id))) {
    const order = [...currentConfig.panelOrder], slots = order.map(id => currentRects.get(id)!);
    if (validSlotRects(slots, order.length)) {
      const main = currentConfig.type === 'main' || currentConfig.type === 'grid' ? 0
        : slots.reduce((best, r, i) => r.w * r.h > slots[best].w * slots[best].h ? i : best, 0);
      const pinned = (i: number) => i !== main && order[i] !== snappedId && lockedIds.has(order[i]);
      const from = order.indexOf(snappedId);
      if (from >= 0 && order.some((_, i) => pinned(i))) {
        const x = zone.includes('left') ? 0 : zone.includes('right') ? 100 : 50;
        const y = zone.includes('top') ? 0 : zone.includes('bottom') ? 100 : 50;
        const distance = (r: PanelRect) => Math.max(r.x - x, 0, x - r.x - r.w) ** 2
          + Math.max(r.y - y, 0, y - r.y - r.h) ** 2
          + ((r.x + r.w / 2 - x) ** 2 + (r.y + r.h / 2 - y) ** 2) * 1e-6;
        const target = zone === 'center' ? main : order.reduce((best, _, i) =>
          !pinned(i) && distance(slots[i]) < distance(slots[best]) ? i : best, from);
        [order[from], order[target]] = [order[target], order[from]];
        const layoutConfig = { ...currentConfig, panelOrder: order, slotRects: slots };
        return { layoutConfig, panelRects: computeRects(layoutConfig, snappedId, stealFraction, sideFractions) };
      }
    }
  }
  const layoutConfig = buildSnapConfig(tabOrder, snappedId, zone, currentConfig);
  return { layoutConfig, panelRects: computeRects(layoutConfig, snappedId, stealFraction, sideFractions) };
}

// ─── Snap Zone Detection ────────────────────────────────────────────────────

export function detectSnapZone(
  mouseX: number,
  mouseY: number,
  containerWidth: number,
  containerHeight: number,
  panelCount: number,
): SnapZone | null {
  if (containerWidth <= 0 || containerHeight <= 0 || !Number.isFinite(mouseX + mouseY)
    || mouseX < 0 || mouseY < 0 || mouseX > containerWidth || mouseY > containerHeight) return null;
  if (panelCount <= 1) return 'center';

  const mx = mouseX / containerWidth;
  const my = mouseY / containerHeight;

  if (panelCount === 2) {
    if (mx < 0.5) {
      return mx < my && mx < (1 - my) ? 'left' : (my < 0.5 ? 'top' : 'bottom');
    } else {
      return (1 - mx) < my && (1 - mx) < (1 - my) ? 'right' : (my < 0.5 ? 'top' : 'bottom');
    }
  }

  if (panelCount === 3) {
    const col = mx < 0.33 ? 0 : mx < 0.67 ? 1 : 2;
    const row = my < 0.33 ? 0 : my < 0.67 ? 1 : 2;
    const zones: SnapZone[][] = [
      ['top-left', 'top', 'top-right'],
      ['left', 'center', 'right'],
      ['bottom-left', 'bottom', 'bottom-right'],
    ];
    return zones[row][col];
  }

  if (panelCount === 4) {
    if (mx < 0.5) {
      return my < 0.5 ? 'top-left' : 'bottom-left';
    } else {
      return my < 0.5 ? 'top-right' : 'bottom-right';
    }
  }

  if (panelCount >= 5) {
    const distances: [SnapZone, number][] = [
      ['left', mx],
      ['right', 1 - mx],
      ['top', my],
      ['bottom', 1 - my],
    ];
    distances.sort((a, b) => a[1] - b[1]);
    return distances[0][0];
  }

  return null;
}

/** Where dropping an open panel at this point would put it. Unlike the plain
 * zones this knows the real tiles, which are rarely equal in size. */
export function detectPanelDrop(mouseX: number, mouseY: number, width: number, height: number,
  panelId: string, config: LayoutConfig | null, rects: Map<string, PanelRect>): SnapZone | null {
  const zone = detectSnapZone(mouseX, mouseY, width, height, rects.size);
  if (!zone || !config) return zone;
  const x = mouseX / width * 100, y = mouseY / height * 100;
  const under = [...rects].find(([, r]) => x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h)?.[0];
  if (!under) return zone;
  // Letting go of a small panel over itself is a cancelled drag, not a request
  // to turn the whole layout around. A large panel needs its own area to aim.
  const own = rects.get(under)!;
  if (under === panelId && own.w * own.h < 4999) return null;
  if (config.type !== 'quarters') return zone;
  return (['top-left', 'top-right', 'bottom-left', 'bottom-right'] as const)[config.panelOrder.indexOf(under)] ?? zone;
}

// ─── Derive Steal Fraction ──────────────────────────────────────────────────

export function deriveStealFraction(
  config: LayoutConfig,
  focusedId: string | null,
  currentRects: Map<string, PanelRect>,
  gutterAxis: 'x' | 'y',
): number {
  if (!focusedId) return 0.5;
  const focusedRect = currentRects.get(focusedId);
  if (!focusedRect) return 0.5;

  const focusedSize = gutterAxis === 'x' ? focusedRect.w : focusedRect.h;
  const numGroups = config.type === 'three-col' && gutterAxis === 'x' ? 3 : 2;
  const equalBase = 100 / numGroups;
  const bigSide = Math.max(focusedSize, 100 - focusedSize);

  if (Math.abs(bigSide - equalBase) < 1) return 0.5;

  const otherBases = 100 - equalBase;
  const newFraction = (bigSide - equalBase) / otherBases;
  return Math.max(0.05, Math.min(0.9, newFraction));
}

// ─── Layout Store ───────────────────────────────────────────────────────────
// Layout persistence is owned by lib/workspaceSerializer.ts (the single
// source of truth for the whole workspace).

export interface LayoutState {
  layout: string | null;
  tabOrder: string[];
  activeTabId: string | null;
  focusedId: string | null;
  /** When set, only this panel is shown; the rest stay mounted but hidden and
   *  are reached through the tab bar. Not persisted — a workspace reopens with
   *  the full mosaic visible. */
  maximizedId: string | null;
  layoutConfig: LayoutConfig | null;
  panelRects: Map<string, PanelRect>;
  stealFraction: StealFraction;
  /** Per-slot height fractions for the 5+ layout's sidebar stack (top to
   *  bottom, normalized at use). Empty = equal split. Sizes belong to the
   *  SLOT, not the panel — reordering keeps the stack shape. */
  sidebarSlotFractions: number[];
  panelTypes: Record<string, PanelType>;
  widgetKinds: Record<string, string>;
  sidebarDragging: boolean;
  sidebarDragSnap: SnapZone | null;
  dragReturnToSidebar: boolean;

  setSidebarDrag: (dragging: boolean, snap: SnapZone | null) => void;
  setDragReturnToSidebar: (returning: boolean) => void;
  addPanel: (id: string, type?: PanelType, force?: boolean) => void;
  addWidgetPanel: (kind: string, zone?: SnapZone) => string;
  removePanel: (id: string) => void;
  restoreLayout: (
    tabOrder: string[],
    activeTabId: string | null,
    focusedId: string | null,
    layoutConfig: LayoutConfig | null,
    panelRects: Map<string, PanelRect>,
    stealFraction: StealFraction,
    panelTypes?: Record<string, PanelType>,
    widgetKinds?: Record<string, string>,
    sidebarSlotFractions?: number[],
  ) => void;
  setActiveTab: (id: string | null) => void;
  setFocused: (id: string | null) => void;
  cycleFocus: (delta: 1 | -1) => void;
  toggleMaximized: (id: string) => void;
  moveTab: (fromIndex: number, toIndex: number) => void;
  setPanelRect: (id: string, rect: PanelRect) => void;
  setRawPanelRects: (rects: Map<string, PanelRect>) => void;
  finishResize: (gutterAxis: 'x' | 'y', gutterBefore: string[], gutterAfter: string[]) => void;
  resetStealFraction: () => void;
  clearPanelRects: () => void;
  applySnap: (snappedId: string, zone: SnapZone) => void;
}

function recompute(
  tabOrder: string[],
  focusedId: string | null,
  stealFraction: StealFraction,
  currentConfig: LayoutConfig | null,
  sideFractions?: number[],
): { layoutConfig: LayoutConfig; panelRects: Map<string, PanelRect> } {
  const config = currentConfig && currentConfig.panelOrder.length === tabOrder.length
    ? { ...currentConfig, panelOrder: placedOrder(tabOrder, currentConfig) }
    : getDefaultConfig(tabOrder, focusedId, currentConfig);
  const rects = computeRects(config, focusedId, stealFraction, sideFractions);
  return { layoutConfig: config, panelRects: rects };
}

export const createLayoutStore = () => create<LayoutState>((set, get) => ({
  layout: null,
  tabOrder: [],
  activeTabId: null,
  focusedId: null,
  maximizedId: null,
  layoutConfig: null,
  panelRects: new Map(),
  stealFraction: { x: 0.5, y: 0.5 },
  sidebarSlotFractions: [],
  panelTypes: {},
  widgetKinds: {},
  sidebarDragging: false,
  sidebarDragSnap: null,
  dragReturnToSidebar: false,

  setSidebarDrag: (dragging, snap) => set({ sidebarDragging: dragging, sidebarDragSnap: snap }),
  setDragReturnToSidebar: (returning) => set({ dragReturnToSidebar: returning }),

  addPanel: (id: string, type: PanelType = 'terminal', force = false) => {
    const state = get();
    if (state.tabOrder.includes(id)) return;
    // `force` re-adopts an already-existing panel (e.g. children of a deleted
    // group) even past the limit — refusing would strand them with no tab, and
    // the orphan purge would then delete them permanently.
    if (!force && state.tabOrder.length >= MAX_PANELS) {
      console.warn(`Panel limit reached (${MAX_PANELS}); cannot add panel ${id}`);
      notifyPanelLimit();
      return;
    }

    const newOrder = [...state.tabOrder, id];
    const newTypes = { ...state.panelTypes, [id]: type };
    const { layoutConfig, panelRects } = recompute(
      newOrder,
      id,
      state.stealFraction,
      state.layoutConfig, // Count changes choose a new config but keep the main/sidebar split.
      state.sidebarSlotFractions,
    );

    const newState = {
      layout: newOrder[0] ?? null,
      tabOrder: newOrder,
      activeTabId: id,
      focusedId: id,
      // A new panel takes over the large view. Behind it, nobody would see it.
      maximizedId: state.maximizedId && id,
      layoutConfig,
      panelRects,
      panelTypes: newTypes,
    };
    set(newState);  },

  addWidgetPanel: (kind: string, zone?: SnapZone) => {
    const state = get();
    // Prevent duplicate widget panels of the same kind
    const alreadyOpen = Object.values(state.widgetKinds).includes(kind);
    if (alreadyOpen) {
      // Focus the existing panel instead
      const existingId = Object.entries(state.widgetKinds).find(([, k]) => k === kind)?.[0];
      // It may live in another group; focusing a panel that is not on screen
      // would leave nothing focused here.
      if (existingId && state.tabOrder.includes(existingId)) {
        get().setActiveTab(existingId);
        get().setFocused(existingId);
      }
      return '';
    }
    if (state.tabOrder.length >= MAX_PANELS) {
      console.warn(`Panel limit reached (${MAX_PANELS}); cannot add widget ${kind}`);
      notifyPanelLimit();
      return '';
    }
    const id = `widget-${kind}-${Date.now()}`;

    const newOrder = [...state.tabOrder, id];
    const newTypes = { ...state.panelTypes, [id]: 'widget' as PanelType };
    const newWidgetKinds = { ...state.widgetKinds, [id]: kind };

    let layoutConfig: LayoutConfig;
    let panelRects: Map<string, PanelRect>;

    if (zone && newOrder.length >= 2) {
      layoutConfig = buildSnapConfig(newOrder, id, zone, state.layoutConfig);
      panelRects = computeRects(layoutConfig, id, state.stealFraction, state.sidebarSlotFractions);
    } else {
      const result = recompute(newOrder, id, state.stealFraction, state.layoutConfig, state.sidebarSlotFractions);
      layoutConfig = result.layoutConfig;
      panelRects = result.panelRects;
    }

    const newState = {
      layout: newOrder[0] ?? null,
      tabOrder: newOrder,
      activeTabId: id,
      focusedId: id,
      maximizedId: zone ? null : state.maximizedId && id,
      layoutConfig,
      panelRects,
      panelTypes: newTypes,
      widgetKinds: newWidgetKinds,
    };
    set(newState);    return id;
  },

  removePanel: (id: string) => {
    const state = get();
    const newOrder = state.tabOrder.filter((t) => t !== id);
    const newTypes = { ...state.panelTypes };
    delete newTypes[id];
    const newWidgetKinds = { ...state.widgetKinds };
    delete newWidgetKinds[id];

    // Select the next tab, or the previous one after closing the last tab.
    const neighbour = newOrder[Math.min(state.tabOrder.indexOf(id), newOrder.length - 1)] ?? null;
    const newFocused = state.focusedId === id ? neighbour : state.focusedId;
    const newActive = state.activeTabId === id ? neighbour : state.activeTabId;
    // Closing the maximized panel drops back to the mosaic rather than
    // silently maximizing whichever panel inherited focus.
    const newMaximized = state.maximizedId === id ? null : state.maximizedId;

    if (newOrder.length === 0) {
      const newState = {
        layout: null,
        tabOrder: [],
        activeTabId: null,
        focusedId: null,
        maximizedId: null,
        layoutConfig: null,
        panelRects: new Map<string, PanelRect>(),
        // Keep panelTypes & widgetKinds — they hold type info for panels
        // in other groups that aren't currently visible in tabOrder
        panelTypes: newTypes,
        widgetKinds: newWidgetKinds,
      };
      set(newState);
      return;
    }

    const { layoutConfig, panelRects } = recompute(
      newOrder,
      newFocused,
      state.stealFraction,
      state.layoutConfig,
      state.sidebarSlotFractions,
    );

    const newState = {
      layout: newOrder[0] ?? null,
      tabOrder: newOrder,
      activeTabId: newActive,
      focusedId: newFocused,
      maximizedId: newMaximized,
      layoutConfig,
      panelRects,
      panelTypes: newTypes,
      widgetKinds: newWidgetKinds,
    };
    set(newState);  },

  restoreLayout: (tabOrder, activeTabId, focusedId, layoutConfig, panelRects, stealFraction, panelTypes, widgetKinds, sidebarSlotFractions) => {
    // Older snapshots recorded the dragged rectangles but not the divider.
    // Recover that width once so the first focus change doesn't discard it.
    if (layoutConfig?.type === 'main' || layoutConfig?.type === 'grid') {
      layoutConfig = {
        ...layoutConfig,
        mainWidthPercent: normalizeMainWidth(layoutConfig.mainWidthPercent
          ?? (layoutConfig.type === 'main' ? (layoutConfig.direction === 'top' || layoutConfig.direction === 'bottom'
            ? panelRects.get(layoutConfig.panelOrder[0])?.h : panelRects.get(layoutConfig.panelOrder[0])?.w) : undefined)),
      };
      layoutConfig = restoreClockwiseOrder(layoutConfig, panelRects);
    }
    // A broken drag could be saved with a gap between panels. Repair it here.
    if (layoutConfig) panelRects = recoverPanelRects(layoutConfig, focusedId, stealFraction,
      sidebarSlotFractions ?? get().sidebarSlotFractions, panelRects);
    if (layoutConfig?.type === 'main') {
      // Old builds saved the actual resized rectangles but could forget
      // footer dividers and split segments. Recover every slot on restore.
      const slots = layoutConfig.panelOrder.map(id => panelRects.get(id)!);
      if (validSlotRects(slots, slots.length)) layoutConfig = { ...layoutConfig, slotRects: slots };
    }
    set((state) => ({
      layout: tabOrder[0] ?? null,
      tabOrder,
      activeTabId,
      focusedId,
      // Any layout swap (group enter/exit, jump, workspace load) leaves the
      // old maximizedId pointing at an id that isn't in this tabOrder, which
      // hides EVERY tile → blank workspace. Always drop back to the mosaic.
      maximizedId: null,
      layoutConfig,
      panelRects,
      stealFraction,
      panelTypes: panelTypes ?? {},
      widgetKinds: widgetKinds ?? {},
      // Callers that don't know about slot fractions keep the current ones.
      sidebarSlotFractions: sidebarSlotFractions ?? state.sidebarSlotFractions,
    }));  },

  setActiveTab: (id: string | null) => {
    // While maximized, picking a tab swaps which panel fills the area rather
    // than dropping back to the mosaic — the tab bar is the navigation.
    const { maximizedId } = get();
    if (maximizedId && id) {
      set({ activeTabId: id, maximizedId: id });
      get().setFocused(id);
      return;
    }
    set({ activeTabId: id });
  },

  toggleMaximized: (id: string) => {
    const state = get();
    if (state.maximizedId === id) {
      set({ maximizedId: null });
      return;
    }
    set({ maximizedId: id, activeTabId: id });
    state.setFocused(id);
  },

  /// Move focus to the next (+1) or previous (-1) panel in tab-strip order,
  /// wrapping around. Does exactly what clicking that tab does, so the 'main'
  /// layout still promotes the newly focused panel to the large slot.
  cycleFocus: (delta: 1 | -1) => {
    const state = get();
    const order = state.tabOrder;
    if (order.length < 2) return;

    const current = state.focusedId ?? state.activeTabId;
    const currentIdx = current ? order.indexOf(current) : -1;
    // Nothing focused yet: step in from whichever end matches the direction.
    const nextIdx =
      currentIdx === -1
        ? (delta === 1 ? 0 : order.length - 1)
        : (currentIdx + delta + order.length) % order.length;

    const nextId = order[nextIdx];
    // Route through setActiveTab so that while maximized, Ctrl+Tab swaps which
    // panel FILLS the area instead of focusing a hidden tile (raw set() would
    // leave the maximized panel showing while focus/keyboard went nowhere).
    get().setActiveTab(nextId);
    get().setFocused(nextId);
  },

  setFocused: (id: string | null) => {
    const state = get();
    if (!state.layoutConfig) return;
    if (id !== null && !state.tabOrder.includes(id)) return;
    const geometry = computeFocusedLayout(state.layoutConfig, id, state.stealFraction,
      state.sidebarSlotFractions, state.panelRects, usePanelLockStore.getState().lockedIds);
    // Focusing a panel is selecting it: the tab strip highlight follows, so
    // clicking inside the mosaic and clicking a tab stay one concept.
    set({
      focusedId: id,
      ...geometry,
      ...(id ? { activeTabId: id } : {}),
    });  },

  moveTab: (fromIndex: number, toIndex: number) => {
    const state = get();
    const newOrder = [...state.tabOrder];
    const [moved] = newOrder.splice(fromIndex, 1);
    newOrder.splice(toIndex, 0, moved);

    // Only the tab strip's display order changes — layoutConfig.panelOrder
    // stays authoritative for geometry, so reordering tabs never destroys
    // a snap arrangement.
    set({ tabOrder: newOrder });  },

  setPanelRect: (id: string, rect: PanelRect) => {
    set((state) => {
      const next = new Map(state.panelRects);
      next.set(id, rect);
      return { panelRects: next };
    });
  },

  setRawPanelRects: (rects: Map<string, PanelRect>) => {
    set({ panelRects: rects });
  },

  finishResize: (gutterAxis: 'x' | 'y', gutterBefore: string[], gutterAfter: string[]) => {
    const current = get();
    const { layoutConfig } = current;
    if (!layoutConfig) return;
    const type = layoutConfig.type;
    const vertical = layoutConfig.direction === 'top' || layoutConfig.direction === 'bottom';
    // Never commit a layout with gaps or overlaps, whatever the drag produced.
    // The dragged main size still wins over the size saved before the drag.
    const dragged = current.panelRects.get(mainSlotOrder(layoutConfig)[0]);
    const panelRects = recoverPanelRects(type === 'main' || type === 'grid'
      ? { ...layoutConfig, mainWidthPercent: normalizeMainWidth(vertical ? dragged?.h : dragged?.w) } : layoutConfig,
      current.focusedId, current.stealFraction, current.sidebarSlotFractions, current.panelRects);
    const state = { ...current, layoutConfig, panelRects };
    const slots = layoutConfig.panelOrder.map(id => state.panelRects.get(id)!);
    const resizedConfig = { ...layoutConfig, slotRects: validSlotRects(slots, slots.length) ? slots : undefined };
    set({ layoutConfig: resizedConfig, panelRects });

    // Main+sidebar widths belong to the layout, not to the focused panel.
    // Only capture the main/sidebar gutter, not dividers inside the bottom strip.
    if ((type === 'main' || type === 'grid') && gutterAxis === (vertical ? 'y' : 'x')) {
      const [mainId, ...otherIds] = mainSlotOrder(state.layoutConfig);
      const neighbours = gutterBefore.includes(mainId) ? gutterAfter : gutterAfter.includes(mainId) ? gutterBefore : [];
      if (otherIds.slice(0, 4).some(id => neighbours.includes(id))) {
        set({ layoutConfig: {
          ...resizedConfig,
          mainWidthPercent: normalizeMainWidth(vertical ? state.panelRects.get(mainId)?.h : state.panelRects.get(mainId)?.w),
        } });
      }
      return;
    }

    // Main+sidebar layout: a y-drag is a sidebar-slot divider. Capture the
    // dragged heights as per-SLOT fractions and leave stealFraction alone —
    // deriveStealFraction reads the main panel here and would corrupt the
    // fraction used by the 2-4 panel layouts.
    if ((type === 'main' || type === 'grid') && gutterAxis === (vertical ? 'x' : 'y')) {
      const sideIds = mainSlotOrder(state.layoutConfig).slice(1, 5);
      const heights = sideIds.map((id) => (vertical ? state.panelRects.get(id)?.w : state.panelRects.get(id)?.h) ?? 0);
      if (heights.every((h) => h > 0)) {
        set({ sidebarSlotFractions: heights });
      }
      return;
    }

    const newFraction = deriveStealFraction(
      state.layoutConfig,
      state.focusedId,
      state.panelRects,
      gutterAxis,
    );

    // Only the dragged axis updates — the cross axis keeps its fraction
    set({ stealFraction: { ...state.stealFraction, [gutterAxis]: newFraction } });  },

  resetStealFraction: () => {
    const state = get();
    if (!state.layoutConfig) return;

    const reset = { x: 0.5, y: 0.5 };
    // Gutter double-click resets the main split and sidebar slot heights too.
    const config = { ...state.layoutConfig, mainWidthPercent: undefined, slotRects: undefined };
    const rects = computeRects(config, state.focusedId, reset, []);
    set({ layoutConfig: config, stealFraction: reset, sidebarSlotFractions: [], panelRects: rects });  },

  clearPanelRects: () => {
    set({ panelRects: new Map() });
  },

  applySnap: (snappedId: string, zone: SnapZone) => {
    const state = get();
    if (!state.tabOrder.includes(snappedId)) return;
    const geometry = computeSnapLayout(state.tabOrder, snappedId, zone, state.layoutConfig, state.stealFraction,
      state.sidebarSlotFractions, state.panelRects, usePanelLockStore.getState().lockedIds);
    set({ ...geometry, focusedId: snappedId, activeTabId: snappedId, maximizedId: null });  },
}));

export const useLayoutStore = createLayoutStore();

/** Add something nobody asked for just now: the focus and the large view stay. */
export function inBackground(add: () => void): void {
  const { focusedId, maximizedId } = useLayoutStore.getState();
  add();
  const now = useLayoutStore.getState();
  if (!focusedId || now.focusedId === focusedId || !now.tabOrder.includes(focusedId)) return;
  now.setFocused(focusedId);
  useLayoutStore.setState({ maximizedId });
}
export type LayoutStore = ReturnType<typeof createLayoutStore>;
