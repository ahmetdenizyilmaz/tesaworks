// npm run dev, then node tools/test-tab-order.mjs [http://127.0.0.1:1420]
import { mkdir } from 'node:fs/promises';
import { chromium, expect } from '@playwright/test';
const browser = await chromium.launch({ channel: 'msedge', headless: true });
const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
const errors = [];
page.setDefaultTimeout(15000);
page.on('pageerror', error => { if (!error.message.includes('WebSocket closed without opened')) errors.push(error.message); });
await page.route('**/tab-order-test', route => route.fulfill({ contentType: 'text/html', body: `<div id="root"></div>
<script type="module">import RefreshRuntime from '/@react-refresh'; RefreshRuntime.injectIntoGlobalHook(window); window.$RefreshReg$ = () => {}; window.$RefreshSig$ = () => type => type; window.__vite_plugin_react_preamble_installed__ = true;</script>
<script type="module" src="/tools/group-panels-fixture.jsx"></script>` }));
const tab = id => page.locator(`[data-tab-id="${id}"]`);
const tile = id => page.locator(`[data-panel-id="${id}"]`);
const state = () => page.evaluate(() => { const s = window.layout.getState(); return { tabs: s.tabOrder, rects: Object.fromEntries(s.panelRects), placed: s.layoutConfig.panelOrder }; });
const marker = page.locator('[data-tab-drop-marker]');
/** Drag one tab to a fraction of another tab's width; dy wobbles off the strip. */
const drag = async (id, target, part, { dy = 0, check } = {}) => {
  const from = await tab(id).boundingBox(), to = await tab(target).boundingBox();
  await page.mouse.move(from.x + 20, from.y + 14); await page.mouse.down();
  await page.mouse.move(from.x + 40, from.y + 14, { steps: 4 });
  await page.mouse.move(to.x + to.width * part, to.y + 14 + dy, { steps: 12 });
  await check?.(to);
  await page.mouse.up(); await expect(marker).toHaveCount(0);
};
try {
  await page.goto(`${process.argv[2] || 'http://127.0.0.1:1420'}/tab-order-test`, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await expect(tab('chat')).toBeVisible({ timeout: 60000 });
  await mkdir('.tmp/tabs', { recursive: true });
  const [work, research] = await page.evaluate(() => [...window.groups.getState().groups.keys()]);
  const start = await state();
  expect(start.tabs).toEqual(['chat', 'terminal', work, research]);

  await drag('chat', work, .9, { check: async to => {
    await expect(marker).toHaveAttribute('data-tab-drop-marker', 'after');
    expect(Math.abs((await marker.boundingBox()).x - to.x - to.width)).toBeLessThan(4);
    await expect(tab(work)).not.toHaveClass(/drop-target/);
    // Tabs stay where they are, so the marker and the pointer agree.
    expect((await tab(work).boundingBox()).x).toBeCloseTo(to.x, 0);
    await page.screenshot({ path: '.tmp/tabs/reorder.png' });
  } });
  expect((await state()).tabs).toEqual(['terminal', work, 'chat', research]);
  await drag(research, work, .1);
  expect((await state()).tabs).toEqual(['terminal', research, work, 'chat']);
  await drag('chat', 'terminal', .2, { dy: 24 });
  expect((await state()).tabs).toEqual(['chat', 'terminal', research, work]);
  console.log('PASS tabs and folders can be reordered beside a folder, with a wobbly hand');

  // The empty strip after the last tab means the end.
  const box = await tab('chat').boundingBox(), last = await tab(work).boundingBox();
  await page.mouse.move(box.x + 20, box.y + 14); await page.mouse.down();
  await page.mouse.move(last.x + last.width + 200, last.y + 14, { steps: 12 }); await page.mouse.up();
  await expect.poll(async () => (await state()).tabs).toEqual(['terminal', research, work, 'chat']);
  const moved = await state();
  expect(moved.rects).toEqual(start.rects); expect(moved.placed).toEqual(start.placed);
  console.log('PASS dropping after the last tab moves to the end, and no panel ever moved');

  await drag('terminal', research, .5, { check: async () => {
    await expect(tab(research)).toHaveClass(/tab-item-drop-target/); await expect(marker).toHaveCount(0);
  } });
  await expect.poll(async () => (await state()).tabs).toEqual([research, work, 'chat']);
  expect(await page.evaluate(id => window.groups.getState().groups.get(id).childIds, research)).toContain('terminal');
  // Escape leaves everything as it was.
  const a = await tab('chat').boundingBox(), b = await tab(research).boundingBox();
  await page.mouse.move(a.x + 20, a.y + 14); await page.mouse.down(); await page.mouse.move(b.x + 4, b.y + 14, { steps: 8 });
  await page.keyboard.press('Escape'); await page.mouse.up();
  await expect(marker).toHaveCount(0); expect((await state()).tabs).toEqual([research, work, 'chat']);
  console.log('PASS the middle of a folder still files the panel, and Escape cancels');

  // Whole panels, grabbed by an empty part of their header.
  await page.evaluate(() => { const s = window.layout.getState();
    for (const name of ['Three', 'Four', 'Five', 'Six'].slice(0, 4 - s.tabOrder.length)) s.addPanel(window.groups.getState().createGroup(null, name), 'group');
    window.layout.getState().setFocused(window.layout.getState().layoutConfig.panelOrder[0]); });
  const dragPanel = async (id, x, y) => {
    await page.waitForTimeout(350);
    const header = await tile(id).locator('.terminal-toolbar').boundingBox();
    // Folder icon, or the title of a chat or terminal panel.
    const px = header.x + 20, py = header.y + 16;
    await page.mouse.move(px, py); await page.mouse.down(); await page.mouse.move(px + 12, py + 6, { steps: 4 });
    await expect(tile(id)).toHaveClass(/mosaic-tile-dragging/);
    if (x !== undefined) await page.mouse.move(x, y, { steps: 10 });
    await page.mouse.up(); await expect(tile(id)).not.toHaveClass(/mosaic-tile-dragging/); await page.waitForTimeout(350);
  };
  const four = await state(), [big, , , corner] = four.placed;
  expect(four.placed.length).toBe(4); expect(four.rects[big].w).toBeGreaterThan(70);
  await dragPanel(corner);
  expect(await state()).toEqual(four);
  const area = await page.locator('.mosaic-container').boundingBox();
  await dragPanel(corner, area.x + area.width * .65, area.y + area.height * .65);
  expect((await state()).placed).toEqual([corner, four.placed[1], four.placed[2], big]);
  await page.evaluate(() => { for (const name of ['Seven', 'Eight']) window.layout.getState().addPanel(window.groups.getState().createGroup(null, name), 'group'); });
  const six = await state();
  await dragPanel(six.placed[2]);
  expect(await state()).toEqual(six);
  await dragPanel(six.placed[0], area.x + 60, area.y + area.height * .5);
  expect(await state()).toEqual(six);
  await dragPanel(six.placed[3], area.x + 60, area.y + area.height * .5);
  expect((await state()).placed).toEqual([six.placed[3], ...six.placed.filter((_, i) => i !== 3)]);
  console.log('PASS panels swap with the one under the pointer, and a drop in place changes nothing');

  await tab(work).click({ button: 'right' });
  await page.getByRole('button', { name: 'Change Color…', exact: true }).click();
  await expect(page.locator('.color-picker-popover')).toBeVisible();
  await page.screenshot({ path: '.tmp/tabs/color.png' });
  await page.locator('.color-picker-popover__input').fill('#ff6b6b'); await page.locator('.color-picker-popover__set').click();
  await expect(tab(work).locator('.tab-provider-icon')).toHaveCSS('color', 'rgb(255, 107, 107)');
  await expect(tile(work).locator('.terminal-toolbar > span').first()).toHaveCSS('color', 'rgb(255, 107, 107)');
  await tab(work).click({ button: 'right' });
  await page.getByRole('button', { name: 'Change Color…', exact: true }).click();
  await page.locator('.color-picker-popover__swatches button').nth(2).click();
  await expect(page.locator('.color-picker-popover')).toHaveCount(0);
  const color = await page.evaluate(id => window.groups.getState().groups.get(id).color, work);
  expect(color).not.toBe('#ff6b6b');
  await page.mouse.move(700, 880); await page.screenshot({ path: '.tmp/tabs/colored.png' });
  await page.evaluate(() => window.roundTrip());
  expect(await page.evaluate(() => [...window.groups.getState().groups.values()].find(g => g.name === 'Work').color)).toBe(color);
  console.log('PASS folder color changes from the tab menu, shows in the folder header, and survives a restart');
  expect(errors).toEqual([]);
} finally { await browser.close(); }
