// npm run dev, then node tools/test-process-drawer.mjs [http://127.0.0.1:1420]
// The process list is synthetic; only this script's own HTTP server is real.
import { createServer } from 'node:http';
import { mkdir } from 'node:fs/promises';
import { chromium, expect } from '@playwright/test';

const web = createServer((_, res) => res.end('<!doctype html><title>x</title><h1>Preview works</h1><p id=o></p><script>o.textContent=(()=>{try{return parent.document?"open":""}catch{return "isolated"}})()</script>'));
await new Promise(done => web.listen(0, '127.0.0.1', done));
const port = web.address().port;
const browser = await chromium.launch({ channel: 'msedge', headless: true });
const page = await browser.newPage({ viewport: { width: 1500, height: 900 } });
const errors = [];
page.on('pageerror', e => { if (!e.message.includes('WebSocket closed')) errors.push(e.message); });
const stops = () => page.evaluate(() => window.calls.filter(c => c.command === 'process_stop').map(c => c.args.pid));
try {
  await page.goto(`${process.argv[2] ?? 'http://127.0.0.1:1420'}/tools/process-drawer-fixture.html`);
  await page.waitForFunction(() => window.panels?.length === 2);
  await page.evaluate(port => {
    const now = Math.floor(Date.now() / 1000), mb = 1024 * 1024, [a, b] = window.panels;
    const make = (pid, patch) => ({ pid, started: now - 3 * 86400, name: 'python.exe', command: 'python -X utf8 serve.py', cwd: 'C:\\work\\website\\_build', memory: 13 * mb,
      depth: 2, panelId: a, kind: 'server', ports: [{ port: 4400 + pid, address: '127.0.0.1' }], connections: 0, tunnel: false, detached: false, knownOrigin: true, ...patch });
    window.processes = [
      make(1, { name: 'claude.exe', command: 'claude --resume', kind: 'agent', ports: [], depth: 0, memory: 420 * mb }),
      make(2, { ports: [{ port, address: '127.0.0.1' }] }), make(3, { connections: 2, cwd: 'C:\\work\\voice-demo', name: 'node.exe', command: 'node server.mjs' }),
      make(4, { kind: 'tool', name: 'python.exe', command: 'python colab-mcp', cwd: 'C:\\work' }),
      make(5, { panelId: b, cwd: 'C:\\work\\shop', name: 'node.exe', command: 'node next start' }),
      make(6, { panelId: b, name: 'cloudflared.exe', command: 'cloudflared tunnel run --token •••', tunnel: true }),
      make(7, { panelId: null, detached: true, knownOrigin: false, cwd: 'C:\\work\\old-site' }),
      make(8, { panelId: null, detached: true, cwd: 'C:\\work\\leftover' }),
    ];
    return window.store.getState().refresh();
  }, port);
  const button = page.locator('.status-servers'), drawer = page.locator('#process-drawer');
  await expect(button).toHaveText('Servers6');
  await button.click(); await expect(drawer).toBeVisible();
  await expect(drawer.locator('.process-group h4 span')).toHaveText(['Website fable', 'Shop server', 'No panel']);
  const row = pid => drawer.locator(`[data-process^="${pid}:"]`);
  await row(2).locator('.process-select').click();
  const frame = page.frameLocator('.process-detail iframe');
  await expect(frame.locator('h1')).toHaveText('Preview works');
  await expect(frame.locator('#o')).toHaveText('isolated');
  await expect(drawer.getByRole('button', { name: 'Open in Preview' })).toBeVisible();
  await mkdir('.tmp/processes', { recursive: true });
  await page.screenshot({ path: '.tmp/processes/servers.png' });
  console.log('PASS servers are grouped by panel and a click shows an isolated live preview');

  await expect(drawer.locator('.process-position')).toHaveText('1 / 6');
  await drawer.getByRole('button', { name: 'Next', exact: true }).click();
  await expect(row(3)).toHaveClass(/is-selected/);
  await page.keyboard.press('Shift+Tab');
  await row(3).locator('.process-select').focus(); await page.keyboard.press('ArrowUp');
  await expect(row(2)).toHaveClass(/is-selected/);
  await drawer.locator('.process-detail .process-danger').click();
  await expect(row(2)).toHaveCount(0); expect(await stops()).toEqual([2]);
  await expect(row(3)).toHaveClass(/is-selected/); await expect(button).toHaveText('Servers5');
  console.log('PASS stepping through servers, and stopping one moves on to the next');

  for (const pid of [6, 7]) {
    await row(pid).locator('.process-stop').click();
    await expect(drawer.locator('.process-warning')).toBeVisible();
    expect(await stops()).toEqual([2]);
  }
  await expect(drawer.locator('.process-detail iframe')).toHaveCount(1);
  await row(6).locator('.process-select').click(); await expect(drawer.locator('.process-detail iframe')).toHaveCount(0);
  await expect(drawer.locator('.process-warning')).toHaveCount(0);
  console.log('PASS tunnels and servers of unknown origin ask first');

  await drawer.getByRole('button', { name: 'Stop idle servers…' }).click();
  await expect(drawer.locator('.process-row')).toHaveCount(2);
  await page.screenshot({ path: '.tmp/processes/idle.png' });
  await drawer.getByRole('checkbox', { name: 'Stop shop' }).uncheck();
  await drawer.getByRole('button', { name: 'Stop 1 server', exact: true }).click();
  await expect.poll(stops).toEqual([2, 8]);
  await expect(row(5)).toHaveCount(1); await expect(row(3)).toHaveCount(1);
  console.log('PASS bulk stop shows its list first and skips connected, tunnel, unknown and unticked servers');

  await page.evaluate(() => window.refuse.add(5));
  await row(5).locator('.process-stop').click();
  await expect(drawer.locator('.process-error')).toContainText('shop: Windows did not stop this process.');
  await expect(row(5)).toHaveCount(1);

  await drawer.getByRole('tab', { name: /All processes/ }).click();
  await expect(row(1)).toContainText('Agent'); await expect(row(1).locator('.process-stop')).toHaveCount(0);
  await row(4).locator('.process-stop').click(); await expect(drawer.locator('.process-warning')).toContainText('An agent started this');
  await page.screenshot({ path: '.tmp/processes/all.png' });
  await drawer.getByRole('button', { name: 'Stop anyway' }).click(); await expect(row(4)).toHaveCount(0);
  console.log('PASS agents cannot be stopped here, agent tools ask first, and a failed stop is reported');

  await row(5).locator('.process-select').click(); await drawer.getByRole('button', { name: 'Go to panel' }).click();
  await expect(drawer).toHaveCount(0);
  expect(await page.evaluate(() => [window.layout.getState().focusedId === window.panels[1], window.shown])).toEqual([true, 1]);
  await button.click(); await page.keyboard.press('Escape'); await expect(drawer).toHaveCount(0);
  await page.setViewportSize({ width: 760, height: 560 }); await button.click();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: '.tmp/processes/narrow.png' });
  expect(errors).toEqual([]);
  console.log('PASS go to panel, Escape, and a small window');
} finally { await browser.close(); web.close(); }
