// npm run dev, then node tools/test-successive-divider-drag.mjs [http://127.0.0.1:1420]
// Repeated fractional drags of the main divider must never open a gap.
import { chromium, expect } from '@playwright/test';

const browser = await chromium.launch({ channel: 'msedge', headless: true });
const page = await browser.newPage({ viewport: { width: 1487, height: 900 } });
const errors = [];
page.on('pageerror', e => { if (!e.message.includes('WebSocket closed')) errors.push(e.message); });
const settle = () => page.waitForFunction(() => !document.getAnimations().some(a => a.playState === 'running'));
const rects = () => page.evaluate(() => [...window.layout.getState().panelRects].map(([id, r]) => [id, r.x, r.y, r.w, r.h]));
const sizes = async () => (await rects()).map(([, ...r]) => r.map(v => v.toFixed(3)).join()).sort();
/** Measure the rendered tiles: the main tile's right edge against the side stack. */
async function checkMainEdge() {
  const state = await page.evaluate(async () => {
    const { computeGutters, validSlotRects } = await import('/src/store/layoutStore.ts');
    const { layoutConfig, panelRects } = window.layout.getState();
    const box = id => document.querySelector(`.mosaic-tile[data-panel-id="${id}"]`).getBoundingClientRect();
    const [main, ...side] = layoutConfig.panelOrder.slice(0, 5);
    const edge = panelRects.get(main).w;
    return {
      valid: validSlotRects([...panelRects.values()], panelRects.size),
      handles: computeGutters(panelRects).filter(g => g.axis === 'x' && Math.abs(g.position - edge) < .001).map(g => [g.start, g.end]),
      gaps: side.map(id => box(id).left - box(main).right),
    };
  });
  expect(state.valid).toBe(true);
  expect(state.handles).toHaveLength(1);
  expect(state.handles[0][0]).toBeCloseTo(0); expect(state.handles[0][1]).toBeCloseTo(100);
  for (const gap of state.gaps) { expect(gap).toBeGreaterThanOrEqual(0); expect(gap).toBeLessThan(20); }
}
/** Grab the main divider near the top or bottom and move it by whole pixels. */
async function drag(dx, at) {
  const ws = await page.locator('.mosaic-container').boundingBox();
  const edge = await page.evaluate(() => { const s = window.layout.getState(); return s.panelRects.get(s.layoutConfig.panelOrder[0]).w; });
  const x = ws.x + ws.width * edge / 100, y = ws.y + ws.height * at;
  await page.mouse.move(x, y); await page.mouse.down();
  await page.mouse.move(x + dx, y, { steps: 6 });
  await page.mouse.up(); await settle();
  const after = await page.evaluate(() => { const s = window.layout.getState(); return s.panelRects.get(s.layoutConfig.panelOrder[0]).w; });
  expect(after).toBeCloseTo(edge + dx / ws.width * 100, 1);
}
try {
  await page.goto(`${process.argv[2] ?? 'http://127.0.0.1:1420'}/tools/window-fixture.html`, { waitUntil: 'domcontentloaded' });
  await expect(page.locator('.tab-item')).toHaveCount(3);
  await page.evaluate(() => {
    for (let i = 0; i < 9; i++) window.creation.createPluginPanel('notepad');
    window.layout.getState().setFocused(window.lichess);
  });
  await expect(page.locator('.mosaic-tile')).toHaveCount(12); await settle();
  for (const [dx, at] of [[-6, .1], [149, .1], [-277, .92], [101, .3], [-13, .6], [67, .92], [-89, .1], [31, .5]]) {
    await drag(dx, at); await checkMainEdge();
  }
  console.log('PASS eight successive fractional drags from the top, middle and bottom keep one full-height divider');

  const last = await sizes();
  const history = name => page.evaluate(async name => {
    const { useWorkspaceHistoryStore } = await import('/src/store/workspaceHistoryStore.ts');
    await useWorkspaceHistoryStore.getState()[name]();
  }, name);
  await history('undo'); await settle(); await checkMainEdge(); expect(await sizes()).not.toEqual(last);
  await history('redo'); await settle(); await checkMainEdge(); expect(await sizes()).toEqual(last);
  console.log('PASS undo and redo');

  for (const id of await page.evaluate(() => window.layout.getState().tabOrder)) {
    await page.locator(`[data-tab-id="${id}"]`).click(); await settle();
    expect(await sizes()).toEqual(last); await checkMainEdge();
  }
  await page.evaluate(() => window.groups.getState().enterGroup(window.group));
  await expect.poll(() => page.evaluate(() => window.groups.getState().getCurrentGroupId())).toBe(await page.evaluate(() => window.group));
  await page.evaluate(() => window.groups.getState().exitGroup());
  await expect(page.locator('.mosaic-tile')).toHaveCount(12); await page.waitForTimeout(400); await settle();
  expect(await sizes()).toEqual(last); await checkMainEdge();
  console.log('PASS sizes survive focusing all twelve panels and entering and leaving a group');

  await page.evaluate(() => window.deserializeWorkspace(JSON.parse(JSON.stringify(window.serializeWorkspace()))));
  await expect(page.locator('.mosaic-tile')).toHaveCount(12); await settle();
  expect(await sizes()).toEqual(last); await checkMainEdge();
  // A workspace saved by the old bug: three side tiles left the main edge.
  await page.evaluate(() => {
    const saved = JSON.parse(JSON.stringify(window.serializeWorkspace()));
    delete saved.layout.layoutConfig.slotRects;
    for (const id of saved.layout.layoutConfig.panelOrder.slice(1, 4)) {
      const r = saved.layout.panelRects[id]; r.w -= 6; r.x += 6;
    }
    window.deserializeWorkspace(saved);
  });
  await expect(page.locator('.mosaic-tile')).toHaveCount(12); await settle();
  expect(await sizes()).toEqual(last); await checkMainEdge();
  console.log('PASS reopening keeps the sizes, and a workspace saved with the gap reopens repaired');

  // A click without movement must not pin the layout, and a panel opened while
  // a divider is held must appear at once and end that gesture.
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.locator('.tab-item')).toHaveCount(3);
  await page.evaluate(() => { const s = window.layout.getState(); s.removePanel(window.group); s.setFocused(window.lichess); });
  await settle();
  const divider = async () => { const g = await page.locator('.mosaic-gutter-x').boundingBox(); return { x: g.x + g.width / 2, y: g.y + 300 }; };
  const width = id => page.evaluate(id => window.layout.getState().panelRects.get(window[id]).w, id);
  let at = await divider();
  await page.mouse.move(at.x, at.y); await page.mouse.down(); await page.mouse.up(); await settle();
  await page.evaluate(() => window.layout.getState().setFocused(window.timer)); await settle();
  expect(await width('timer')).toBe(75);
  at = await divider();
  await page.mouse.move(at.x, at.y); await page.mouse.down(); await page.mouse.move(at.x + 60, at.y, { steps: 3 });
  await page.evaluate(() => window.creation.createPluginPanel('notepad'));
  await expect(page.locator('.mosaic-tile')).toHaveCount(3);
  const opened = await sizes();
  await page.mouse.move(at.x + 120, at.y, { steps: 3 });
  await expect(page.locator('.mosaic-tile')).toHaveCount(3);
  await page.mouse.up(); await settle();
  expect(await sizes()).toEqual(opened);
  await expect(page.locator('.mosaic-gutter-dragging')).toHaveCount(0);
  expect(await page.evaluate(() => document.body.style.cursor)).toBe('');
  console.log('PASS clicking a divider does not pin it, and a panel opened mid-drag appears immediately');

  // Four panels with a row dragged small: a real click must enlarge its target.
  await page.evaluate(() => window.creation.createPluginPanel('notepad'));
  await expect(page.locator('.mosaic-tile')).toHaveCount(4); await settle();
  const row = await page.locator('.mosaic-gutter-y').first().boundingBox();
  await page.mouse.move(row.x + row.width / 2, row.y + row.height / 2); await page.mouse.down();
  await page.mouse.move(row.x + row.width / 2, row.y + row.height / 2 - 120, { steps: 6 }); await page.mouse.up(); await settle();
  const four = await page.evaluate(() => window.layout.getState().layoutConfig.panelOrder);
  for (const id of [...four, four[0]]) {
    const tile = page.locator(`.mosaic-tile[data-panel-id="${id}"]`);
    if (await tile.locator('.unfocused-overlay').count()) await tile.locator('.unfocused-overlay').click();
    await page.waitForTimeout(320); await settle();
    const r = await page.evaluate(id => window.layout.getState().panelRects.get(id), id);
    expect(r.w).toBeGreaterThan(50); expect(r.h).toBeGreaterThan(75);
  }
  console.log('PASS clicking each of four panels enlarges it after a divider was dragged');
  expect(errors).toEqual([]);
} finally { await browser.close(); }
