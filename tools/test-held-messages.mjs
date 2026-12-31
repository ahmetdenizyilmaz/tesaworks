// npm run dev, then node tools/test-held-messages.mjs [http://127.0.0.1:1420]
// The notice over a terminal whose panel messages wait for the person. The
// waiting itself is tested in Rust (pty/input.rs, tools/test-rust.ps1 -ClaudeInput).
import { mkdir } from 'node:fs/promises';
import { chromium, expect } from '@playwright/test';
const browser = await chromium.launch({ channel: 'msedge', headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1400, height: 800 } }), errors = [];
  page.on('pageerror', error => { if (!error.message.includes('WebSocket closed')) errors.push(error.message); });
  await page.route('**/held-messages-test', route => route.fulfill({ contentType: 'text/html', body: `<div id="root"></div>
<script type="module">import RefreshRuntime from '/@react-refresh'; RefreshRuntime.injectIntoGlobalHook(window); window.$RefreshReg$ = () => {}; window.$RefreshSig$ = () => type => type; window.__vite_plugin_react_preamble_installed__ = true;</script>
<script type="module">await import('/tools/panel-ui-fixture.jsx'); window.held = await import('/src/lib/heldMessages.ts'); window.clock = await import('/src/lib/panelActivityClock.ts');
window.showMosaic(3); window.held.initHeldMessages(); window.ready = true;</script>` }));
  await page.goto(`${process.argv[2] ?? 'http://127.0.0.1:1420'}/held-messages-test`);
  await page.waitForFunction(() => window.ready && window.calls.some(c => c.command === 'pty_held'));
  await expect(page.locator('.xterm')).toHaveCount(3);
  const id = 'codex-ui', tile = page.locator(`.mosaic-tile[data-panel-id="${id}"]`), notice = page.locator('.held-messages');
  const hold = count => page.evaluate(payload => window.__TAURI_INTERNALS__.invoke('plugin:event|emit', { event: 'pty-held', payload }), { id, count });
  const calls = name => page.evaluate(name => window.calls.filter(c => c.command === name).map(c => c.args), name);
  const size = () => tile.locator('.xterm-screen').evaluate(el => el.getBoundingClientRect().toJSON());

  await tile.locator('.xterm').click();
  await page.keyboard.type('half a ');
  const before = await size(), resizes = (await calls('pty_resize')).length;
  await hold(1);
  await expect(notice).toHaveCount(1);
  expect(await notice.evaluate(el => getComputedStyle(el).visibility)).toBe('hidden');
  await expect(notice).toBeVisible();
  await expect(tile.locator('.held-messages')).toContainText('1 message is waiting for you to finish');
  expect(await page.evaluate(id => window.clock.hasTerminalDraft(id), id)).toBe(true);
  await hold(2);
  await expect(notice).toContainText('2 messages are waiting');
  await page.waitForTimeout(300);
  await mkdir('.tmp/held', { recursive: true });
  await page.screenshot({ path: '.tmp/held/notice.png' });
  expect(await size()).toEqual(before);
  expect((await calls('pty_resize')).length).toBe(resizes);
  console.log('PASS the notice appears after a short pause and does not move or resize the terminal');

  await notice.getByRole('button', { name: 'Deliver now' }).click();
  expect(await calls('pty_deliver_now')).toEqual([{ id }]);
  await page.keyboard.type('thought');
  expect((await calls('pty_write')).filter(c => c.id === id).map(c => c.data).join('')).toContain('half a thought');
  console.log('PASS Deliver now reaches the right terminal and typing goes on');

  await page.setViewportSize({ width: 560, height: 800 });
  await page.waitForTimeout(400);
  const [box, outer] = [await notice.boundingBox(), await tile.boundingBox()];
  expect(box.x).toBeGreaterThanOrEqual(outer.x);
  expect(box.x + box.width).toBeLessThanOrEqual(outer.x + outer.width);
  await expect(notice.getByRole('button')).toBeInViewport();
  await page.screenshot({ path: '.tmp/held/narrow.png' });
  await hold(0);
  await expect(notice).toHaveCount(0);
  console.log('PASS it fits a narrow panel and disappears once everything is delivered');
  expect(errors).toEqual([]);
} finally { await browser.close(); }
