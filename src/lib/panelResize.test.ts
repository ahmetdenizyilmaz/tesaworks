import { expect, it } from 'vitest';
import { computeGutters, computeRects, validSlotRects, createLayoutStore, computeSnapLayout, recoverPanelRects } from '../store/layoutStore';
import { usePanelLockStore } from '../store/panelLockStore';
import type { LayoutConfig, PanelRect } from '../types/session';
import { resizePanels } from './panelResize';

const rectMap = (...rects: PanelRect[]) => new Map(rects.map((r, i) => [String(i), r]));

it.each(['left', 'right', 'top', 'bottom'] as const)('resizes the complete main/footer group in a twelve-panel %s layout', direction => {
  const config: LayoutConfig = { type: 'main', direction, panelOrder: Array.from({ length: 12 }, (_, i) => String(i)) };
  const rects = computeRects(config, '0', { x: .5, y: .5 });
  const axis = direction === 'top' || direction === 'bottom' ? 'y' : 'x';
  const gutter = computeGutters(rects).find(g => g.axis === axis && g.panelsBefore.concat(g.panelsAfter).includes('0'))!;
  const delta = direction === 'left' || direction === 'top' ? -30 : 30;
  const changed = resizePanels(rects, gutter, delta);
  expect(changed.get('0')![axis === 'x' ? 'w' : 'h']).toBeCloseTo(50);
  expect(validSlotRects([...changed.values()], 12)).toBe(true);
  const again = computeGutters(changed).find(g => g.axis === axis && g.panelsBefore.concat(g.panelsAfter).includes('0'))!;
  const restored = resizePanels(changed, again, -delta);
  for (const [id, r] of rects) for (const key of ['x', 'y', 'w', 'h'] as const) expect(restored.get(id)![key]).toBeCloseTo(r[key]);
});

it('does not join nearby dividers or aligned segments separated by another panel', () => {
  const close = rectMap({ x: 0, y: 0, w: 50, h: 50 }, { x: 50, y: 0, w: 50, h: 50 },
    { x: 0, y: 50, w: 50.5, h: 50 }, { x: 50.5, y: 50, w: 49.5, h: 50 });
  expect(computeGutters(close).filter(g => g.axis === 'x')).toHaveLength(2);
  const separated = rectMap({ x: 0, y: 0, w: 50, h: 25 }, { x: 50, y: 0, w: 50, h: 25 },
    { x: 0, y: 25, w: 100, h: 50 }, { x: 0, y: 75, w: 50, h: 25 }, { x: 50, y: 75, w: 50, h: 25 });
  const gutters = computeGutters(separated).filter(g => g.axis === 'x');
  expect(gutters).toHaveLength(2);
  const changed = resizePanels(separated, gutters[0], 15);
  expect(changed.get('3')).toEqual(separated.get('3'));
  expect(changed.get('4')).toEqual(separated.get('4'));
  expect(validSlotRects([...changed.values()], 5)).toBe(true);
});

it('keeps narrow footer dividers movable and clamps without gaps, overlap, or a jump on grab', () => {
  const rects = rectMap({ x: 0, y: 0, w: 100, h: 80 }, { x: 0, y: 80, w: 90, h: 20 },
    { x: 90, y: 80, w: 5, h: 20 }, { x: 95, y: 80, w: 5, h: 20 });
  const gutter = computeGutters(rects).find(g => g.axis === 'x' && g.position === 95)!;
  expect(resizePanels(rects, gutter, 0)).toEqual(rects);
  for (const delta of [-100, -1, 1, 100]) {
    const next = resizePanels(rects, gutter, delta);
    expect(next.get('2')!.w).not.toBe(5);
    expect(next.get('0')).toEqual(rects.get('0'));
    expect(validSlotRects([...next.values()], 4)).toBe(true);
  }
});

it('preserves nonuniform footer proportions when its shared outer divider moves', () => {
  const rects = rectMap({ x: 0, y: 0, w: 60, h: 80 }, { x: 60, y: 0, w: 40, h: 100 },
    { x: 0, y: 80, w: 10, h: 20 }, { x: 10, y: 80, w: 20, h: 20 }, { x: 30, y: 80, w: 30, h: 20 });
  const gutter = computeGutters(rects).find(g => g.axis === 'x' && g.position === 60)!;
  const changed = resizePanels(rects, gutter, -30);
  expect(['2', '3', '4'].map(id => changed.get(id)!.w)).toEqual([5, 10, 15]);
  expect(validSlotRects([...changed.values()], 5)).toBe(true);
});

it('keeps locked small panels at the same geometry in both drag preview and committed drops', () => {
  usePanelLockStore.setState({ lockedIds: new Set() });
  try {
    const layout = createLayoutStore();
    for (let i = 0; i < 7; i++) layout.getState().addPanel(String(i));
    layout.getState().setFocused('0');
    const pinned = layout.getState().layoutConfig!.panelOrder[2];
    usePanelLockStore.getState().setLocked(pinned, true);
    const fixed = layout.getState().panelRects.get(pinned);
    for (const zone of ['left', 'right', 'top', 'bottom', 'center', 'top-right', 'bottom-left'] as const) {
      const state = layout.getState();
      const preview = computeSnapLayout(state.tabOrder, '4', zone, state.layoutConfig, state.stealFraction,
        state.sidebarSlotFractions, state.panelRects, usePanelLockStore.getState().lockedIds);
      layout.getState().applySnap('4', zone);
      expect(layout.getState().panelRects).toEqual(preview.panelRects);
      expect(layout.getState().panelRects.get(pinned)).toEqual(fixed);
      expect(validSlotRects([...preview.panelRects.values()], 7)).toBe(true);
    }
  } finally { usePanelLockStore.setState({ lockedIds: new Set() }); }
});

const mainConfig = (direction: LayoutConfig['direction'], count = 12): LayoutConfig =>
  ({ type: 'main', direction, mainWidthPercent: 80, panelOrder: Array.from({ length: count }, (_, i) => String(i)) });
/** Every handle on the edge between the main panel and its side stack. */
const mainHandles = (rects: Map<string, PanelRect>, direction: LayoutConfig['direction']) => {
  const main = rects.get('0')!;
  const axis = direction === 'top' || direction === 'bottom' ? 'y' : 'x';
  const edge = { left: main.x + main.w, right: main.x, top: main.y + main.h, bottom: main.y }[direction as 'left'];
  return computeGutters(rects).filter(g => g.axis === axis && Math.abs(g.position - edge) < .0001);
};

it.each([[12, -.4], [8, -18.6]])('keeps the whole main divider connected after a fractional drag (%s panels, %s)', (count, firstDelta) => {
  const initial = computeRects(mainConfig('left', count), '0', { x: .5, y: .5 });
  const first = resizePanels(initial, mainHandles(initial, 'left')[0], firstDelta);
  expect(validSlotRects([...first.values()], count)).toBe(true);
  const handles = mainHandles(first, 'left');
  const upper = handles.find(g => g.start === 0)!;
  const second = resizePanels(first, upper, 10);
  expect(validSlotRects([...second.values()], count)).toBe(true);
  expect(handles).toHaveLength(1);
  expect(upper.end).toBeCloseTo(100);
  const edge = 80 + firstDelta + 10;
  expect(second.get('0')!.w).toBeCloseTo(edge);
  for (const id of ['1', '2', '3', '4']) expect(second.get(id)!.x).toBeCloseTo(edge);
});

const directions = ['left', 'right', 'top', 'bottom'] as const;

it.each(directions)('keeps every divider usable through many fractional drags in the %s layout', direction => {
  let seed = 7;
  const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  for (const count of [5, 6, 8, 12]) {
    let rects = computeRects(mainConfig(direction, count), '0', { x: .5, y: .5 });
    for (let step = 0; step < 300; step++) {
      const main = mainHandles(rects, direction);
      expect(main).toHaveLength(1);
      expect([main[0].start, main[0].end].map(v => Math.round(v * 1000) / 1000)).toEqual([0, 100]);
      const gutters = computeGutters(rects);
      const gutter = step % 3 ? gutters[Math.floor(random() * gutters.length)] : main[0];
      // Whole pixels of a 1487px workspace, as a real pointer produces.
      const next = resizePanels(rects, gutter, Math.round((random() - .5) * 400) / 1487 * 100);
      expect(validSlotRects([...next.values()], count)).toBe(true);
      rects = next;
    }
  }
});

/** The saved result of the old bug: three side tiles left the main edge. */
function brokenRects(direction: LayoutConfig['direction']) {
  const flat = resizePanels(computeRects(mainConfig('left'), '0', { x: .5, y: .5 }),
    mainHandles(computeRects(mainConfig('left'), '0', { x: .5, y: .5 }), 'left')[0], -20);
  const heights = [10, 20, 30, 40];
  let y = 0;
  heights.forEach((h, i) => { flat.set(String(i + 1), { x: 60, w: 40, y, h }); y += h; });
  // Nonuniform footer: panels 5..11 fill from the right.
  const widths = [15, 5, 5, 5, 10, 10, 10];
  let right = 60;
  widths.forEach((w, i) => { right -= w; flat.set(String(i + 5), { x: right, y: 80, w, h: 20 }); });
  const orient = (rects: Map<string, PanelRect>) => {
    const slots = [...rects.values()];
    const order = direction === 'top' || direction === 'right' ? ['0', ...[...rects.keys()].slice(1).reverse()] : [...rects.keys()];
    return new Map(order.map((id, i) => {
      const r = slots[i];
      return [id, direction === 'right' ? { ...r, x: 100 - r.x - r.w } : direction === 'top' ? { x: r.y, y: r.x, w: r.h, h: r.w }
        : direction === 'bottom' ? { x: r.y, y: 100 - r.x - r.w, w: r.h, h: r.w } : r];
    }));
  };
  const good = orient(flat);
  const bad = new Map(flat);
  for (const id of ['1', '2', '3']) bad.set(id, { ...bad.get(id)!, x: 70, w: 30 });
  return { good, bad: orient(bad) };
}
const expectRects = (actual: Map<string, PanelRect>, expected: Map<string, PanelRect>) => {
  expect(actual.size).toBe(expected.size);
  for (const [id, r] of expected) for (const key of ['x', 'y', 'w', 'h'] as const) expect(actual.get(id)![key]).toBeCloseTo(r[key]);
};

it.each(directions)('repairs a saved %s layout with a gap and keeps the chosen sizes, order and later focus changes', direction => {
  const { good, bad } = brokenRects(direction);
  const config = mainConfig(direction), ids = config.panelOrder, fraction = { x: .5, y: .5 };
  expect(validSlotRects([...good.values()], 12)).toBe(true);
  expect(validSlotRects([...bad.values()], 12)).toBe(false);
  expect(recoverPanelRects(config, '0', fraction, [], good)).toBe(good);

  const store = createLayoutStore();
  store.getState().restoreLayout(ids, '0', '0', { ...config, mainWidthPercent: 60 }, bad, fraction);
  expectRects(store.getState().panelRects, good);
  expect(store.getState().layoutConfig!.panelOrder).toEqual(ids);
  expect(store.getState().tabOrder).toEqual(ids);
  const slots = [...good.values()].map(r => r.w * r.h).sort((a, b) => a - b);
  for (const id of ['4', '9', '0']) {
    store.getState().setFocused(id);
    const rects = store.getState().panelRects;
    expectRects(new Map([[id, rects.get(id)!]]), new Map([[id, good.get('0')!]]));
    [...rects.values()].map(r => r.w * r.h).sort((a, b) => a - b).forEach((area, i) => expect(area).toBeCloseTo(slots[i]));
  }
});

it('falls back to layout settings for unrecoverable geometry and never commits a gap', () => {
  const config = { ...mainConfig('left'), mainWidthPercent: 65 }, ids = config.panelOrder, fraction = { x: .5, y: .5 };
  const junk = new Map(ids.map(id => [id, { x: 0, y: 0, w: 10, h: 10 }]));
  const store = createLayoutStore();
  store.getState().restoreLayout(ids, '0', '0', config, junk, fraction);
  expect(store.getState().panelRects.get('0')).toMatchObject({ x: 0, y: 0, w: 65, h: 80 });
  expect(validSlotRects([...store.getState().panelRects.values()], 12)).toBe(true);

  const { good, bad } = brokenRects('left');
  store.getState().setRawPanelRects(bad);
  store.getState().finishResize('x', ['0'], ['1', '2', '3']);
  expectRects(store.getState().panelRects, good);
  expect(validSlotRects(store.getState().layoutConfig!.slotRects, 12)).toBe(true);
  expect(store.getState().layoutConfig!.mainWidthPercent).toBe(60);
});
