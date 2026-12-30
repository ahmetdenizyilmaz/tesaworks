// npm run dev, then node tools/test-terminal-gpu.mjs [base URL]
// Real panels drawn with WebGL: fallback, limits, window moves and the cursor.
import { chromium, expect } from '@playwright/test';
import { mkdirSync } from 'node:fs';
const base = process.argv[2] || 'http://127.0.0.1:1420';
const shots = '.tmp/terminal-gpu';
mkdirSync(shots, { recursive: true });
const browser = await chromium.launch({ channel: 'msedge', headless: true,
  // Real 200% scaling. Playwright's emulated deviceScaleFactor reports canvas
  // sizes in CSS pixels, which makes xterm draw outside a half-size canvas.
  args: ['--force-device-scale-factor=2', '--window-size=1600,950', '--enable-gpu', '--ignore-gpu-blocklist'] });
const GPU = '.xterm-screen > canvas:not(.xterm-link-layer)';

async function open(name, panels, init) {
  const context = await browser.newContext({ viewport: null });
  const page = await context.newPage();
  if (init) await page.addInitScript(init);
  const errors = [], warnings = [];
  const watch = p => {
    p.on('pageerror', e => { if (!e.message.includes('WebSocket closed')) errors.push(e.message); });
    p.on('console', m => { if (/too many active webgl/i.test(m.text())) warnings.push(m.text()); });
  };
  watch(page); context.on('page', watch);
  await page.route(`**/${name}`, route => route.fulfill({ contentType: 'text/html', body: `<div id="root"></div>
<script type="module">import RefreshRuntime from '/@react-refresh'; RefreshRuntime.injectIntoGlobalHook(window); window.$RefreshReg$ = () => {}; window.$RefreshSig$ = () => type => type; window.__vite_plugin_react_preamble_installed__ = true;</script>
<script type="module" src="/tools/panel-ui-fixture.jsx"></script>` }));
  await page.goto(`${base}/${name}`);
  await page.waitForFunction(() => !!window.showMosaic);
  await page.evaluate(count => window.showMosaic(count), panels);
  await expect(page.locator('.xterm')).toHaveCount(panels);
  return { page, context, errors, warnings };
}
const screenText = (page, id = 'codex-ui') => page.evaluate(id => {
  const b = window.terminals.get(id).buffer.active;
  return Array.from({ length: b.length }, (_, y) => b.getLine(y).translateToString(true)).join('\n');
}, id);

async function settingAndCursor() {
  const { page, context, errors } = await open('gpu-setting', 3);
  await expect(page.locator(GPU)).toHaveCount(3);
  await expect(page.locator('.xterm-rows')).toHaveCount(0);
  const sample = '\x1b[2J\x1b[H\x1b[1mBold\x1b[0m \x1b[31mred\x1b[0m \x1b[32mgreen\x1b[0m \x1b[7m inverse \x1b[0m \x1b[4munderline\x1b[0m Türkçe ığüşöç 漢字 ✻ ● ⏵⏵\r\n'
    + '╭──────────────╮\r\n│ > draft text │\r\n╰──────────────╯\r\n\x1b[48;5;236m+ added line   \x1b[0m\r\n';
  await page.evaluate(data => window.writeTerminalOutput(data), sample);
  await page.waitForTimeout(300);
  const tile = page.locator('[data-panel-id="codex-ui"] .xterm-screen');
  await tile.screenshot({ path: `${shots}/webgl.png` });
  // Prove that glyphs reach the canvas: a blank canvas compresses to nothing.
  const drawn = await tile.screenshot();
  await page.evaluate(() => window.writeTerminalOutput('\x1b[?1049h\x1b[2J'));
  await page.waitForTimeout(200);
  const empty = await tile.screenshot();
  expect(drawn.length).toBeGreaterThan(empty.length * 1.3);
  await page.evaluate(() => window.writeTerminalOutput('\x1b[?1049l'));
  const before = await screenText(page);
  const spawns = () => page.evaluate(() => window.calls.filter(c => /spawn|kill/.test(c.command)).length);
  const spawned = await spawns();
  await page.evaluate(() => window.settingsStore.getState().updateSettings({ gpuTerminals: false }));
  await expect(page.locator(GPU)).toHaveCount(0);
  await expect(page.locator('[data-panel-id="codex-ui"] .xterm-rows')).toContainText('draft text');
  await page.waitForTimeout(300);
  await tile.screenshot({ path: `${shots}/dom.png` });
  await page.evaluate(() => window.settingsStore.getState().updateSettings({ gpuTerminals: true }));
  await expect(page.locator(GPU)).toHaveCount(3);
  expect(await screenText(page)).toBe(before);
  expect(await spawns()).toBe(spawned);
  console.log('PASS the setting switches renderers live without losing text or restarting an agent');

  // The cursor guard must hide the painted cursor, not only the DOM one.
  await page.evaluate(() => { const t = window.terminals.get('codex-ui'); t.options.cursorBlink = false; t.focus(); return window.writeTerminalOutput('\x1b[2J\x1b[H\x1b[3;5H'); });
  await page.waitForTimeout(200);
  const cell = async (x, y) => {
    const box = await tile.boundingBox();
    const { cols, rows } = await page.evaluate(() => { const t = window.terminals.get('codex-ui'); return { cols: t.cols, rows: t.rows }; });
    const w = box.width / cols, h = box.height / rows;
    return (await page.screenshot({ clip: { x: box.x + x * w + 1, y: box.y + y * h + 2, width: w - 2, height: h - 4 } })).toString('base64');
  };
  const blank = await cell(20, 8);
  expect(await cell(4, 2)).not.toBe(blank);
  // Codex redraws its spinner and leaves the real cursor there for a moment.
  const composer = '\x1b[2J\x1b[H\x1b[10;1H› draft\x1b[12;1H  gpt-test medium\x1b[10;8H';
  await page.evaluate(data => window.writeTerminalOutput(data), composer);
  await page.evaluate(() => window.writeTerminalOutput('\x1b[5;1HThinking...'));
  await page.waitForTimeout(200);
  await expect(page.locator('[data-panel-id="codex-ui"] .terminal-cursor-guarded')).toHaveCount(1);
  expect(await cell(11, 4)).toBe(blank);
  expect(await cell(7, 9)).not.toBe(blank);
  await page.evaluate(() => window.writeTerminalOutput('\x1b[10;8H'));
  await page.waitForTimeout(200);
  await expect(page.locator('.terminal-cursor-guarded')).toHaveCount(0);
  expect(await cell(7, 9)).not.toBe(blank);
  await page.evaluate(() => window.writeTerminalOutput('\x1b[5;12H'));
  await expect(page.locator('.terminal-cursor-guarded')).toHaveCount(1);
  // The CLI must still be told that its cursor is visible (DECRQM 25 -> set).
  await page.evaluate(() => { window.calls = []; return window.writeTerminalOutput('\x1b[?25$p'); });
  await expect.poll(() => page.evaluate(() => window.calls.filter(c => c.command === 'pty_write').map(c => c.args.data).join(''))).toContain('?25;1$y');
  console.log('PASS the guarded cursor disappears from the canvas while the CLI still sees it as visible');
  expect(errors).toEqual([]);
  await context.close();
}

async function limits() {
  const { page, context, errors, warnings } = await open('gpu-limits', 12);
  await expect(page.locator(GPU)).toHaveCount(10);
  await expect(page.locator('.xterm-rows')).toHaveCount(2);
  // Closing a GPU terminal hands its place to one that was waiting.
  const id = await page.evaluate(gpu => [...document.querySelectorAll('[data-panel-id]')]
    .filter(t => t.querySelector(gpu) && t.dataset.panelId !== 'codex-ui')[0].dataset.panelId, GPU);
  await page.evaluate(id => window.layout.getState().removePanel(id), id);
  await expect(page.locator('.xterm')).toHaveCount(11);
  await expect(page.locator(GPU)).toHaveCount(10);
  await expect(page.locator('.xterm-rows')).toHaveCount(1);
  console.log('PASS at most 10 terminals use the GPU and a waiting one takes over a freed place');
  // The terminal in use always gets the GPU, replacing the one used longest ago.
  const slow = await page.evaluate(gpu => [...document.querySelectorAll('.xterm')].find(t => !t.querySelector(gpu)).closest('[data-panel-id]').dataset.panelId, GPU);
  await page.evaluate(id => window.terminals.get(id).focus(), slow);
  await expect(page.locator(`[data-panel-id="${slow}"] ${GPU}`)).toHaveCount(1);
  await expect(page.locator(GPU)).toHaveCount(10);
  console.log('PASS focusing a terminal gives it a GPU place');
  // Remounting without releasing contexts would soon exceed Chromium's 16.
  for (let i = 0; i < 12; i++) {
    const popup = page.waitForEvent('popup');
    await page.evaluate(() => window.workspaceWindows.detachPanel('codex-ui'));
    const child = await popup;
    await expect(child.locator('.xterm')).toHaveCount(1);
    if (!i) {
      await child.locator('.xterm-screen').click();
      await expect(child.locator(GPU)).toHaveCount(1);
    }
    await page.evaluate(() => window.workspaceWindows.movePanelToWindow('codex-ui', null));
    await expect(page.locator('.xterm')).toHaveCount(11);
  }
  await expect(page.locator(GPU)).toHaveCount(10);
  await page.waitForTimeout(500);
  expect(warnings).toEqual([]);
  expect(await page.evaluate(gpu => [...document.querySelectorAll(gpu)].filter(c => c.getContext('webgl2').isContextLost()).length, GPU)).toBe(0);
  expect(errors).toEqual([]);
  console.log('PASS 12 moves between windows leave every visible GPU terminal alive');
  await context.close();
}

async function driverReset() {
  const { page, context, errors } = await open('gpu-reset', 2);
  await expect(page.locator(GPU)).toHaveCount(2);
  await page.evaluate(() => window.writeTerminalOutput('BEFORE RESET\r\n'));
  await page.evaluate(gpu => document.querySelector(`[data-panel-id="codex-ui"] ${gpu}`).getContext('webgl2').getExtension('WEBGL_lose_context').loseContext(), GPU);
  const rows = page.locator('[data-panel-id="codex-ui"] .xterm-rows');
  await expect(rows).toContainText('BEFORE RESET', { timeout: 6000 });
  await page.evaluate(() => window.writeTerminalOutput('AFTER RESET\r\n'));
  await expect(rows).toContainText('AFTER RESET');
  await expect(page.locator(GPU)).toHaveCount(1);
  await expect(page.locator(GPU)).toHaveCount(2, { timeout: 13000 });
  expect(await screenText(page)).toContain('AFTER RESET');
  expect(errors).toEqual([]);
  console.log('PASS a lost GPU context falls back with its text, then returns to the GPU');
  await context.close();
}

async function sharedReset() {
  const { page, context, errors } = await open('gpu-shared-reset', 5);
  await expect(page.locator(GPU)).toHaveCount(5);
  await page.evaluate(gpu => document.querySelectorAll(gpu).forEach(c => c.getContext('webgl2').getExtension('WEBGL_lose_context').loseContext()), GPU);
  await expect(page.locator(GPU)).toHaveCount(0, { timeout: 6000 });
  await expect(page.locator(GPU)).toHaveCount(5, { timeout: 14000 });
  expect(errors).toEqual([]);
  console.log('PASS one reset that hits five terminals counts once, and all return to the GPU');
  await context.close();
}

async function refusedContext() {
  const { page, context, errors } = await open('gpu-refused', 3, () => {
    window.refuseGpu = true;
    const real = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (type, ...rest) {
      return type === 'webgl2' && window.refuseGpu ? null : real.call(this, type, ...rest);
    };
  });
  await expect(page.locator('.xterm-rows')).toHaveCount(3);
  await page.evaluate(() => window.writeTerminalOutput('STILL READABLE\r\n'));
  await expect(page.locator('[data-panel-id="codex-ui"] .xterm-rows')).toContainText('STILL READABLE');
  await page.evaluate(() => { window.refuseGpu = false; });
  await expect(page.locator(GPU)).toHaveCount(3, { timeout: 13000 });
  expect(await screenText(page)).toContain('STILL READABLE');
  expect(errors).toEqual([]);
  console.log('PASS a refused GPU context is tried again instead of being given up for good');
  await context.close();
}

try {
  const results = await Promise.allSettled([settingAndCursor(), limits(), driverReset(), sharedReset(), refusedContext()]);
  for (const r of results) if (r.status === 'rejected') { console.error('FAIL', r.reason); process.exitCode = 1; }
} finally { await browser.close(); }
