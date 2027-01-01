// node node_modules/vite/bin/vite.js --host 127.0.0.1, then node tools/test-whats-new.mjs
// The release notes shown once after an update, and the same notes in About.
import { mkdir } from 'node:fs/promises';
import { chromium, expect } from '@playwright/test';
const browser = await chromium.launch({ channel: 'msedge', headless: true }), base = process.argv[2] ?? 'http://127.0.0.1:1420';
try {
  const errors = [];
  const open = async (stored, extra = '', viewport = { width: 1100, height: 760 }) => {
    const context = await browser.newContext({ viewport }), page = await context.newPage();
    page.on('pageerror', error => { if (!error.message.includes('WebSocket closed')) errors.push(error.message); });
    await page.route('**/whats-new-test', route => route.fulfill({ contentType: 'text/html', body: `<div id="root"></div>
<script type="module">import RefreshRuntime from '/@react-refresh'; RefreshRuntime.injectIntoGlobalHook(window); window.$RefreshReg$ = () => {}; window.$RefreshSig$ = () => type => type; window.__vite_plugin_react_preamble_installed__ = true;</script>
<script type="module">const stored = ${JSON.stringify(stored)};
if (!sessionStorage.seeded) { sessionStorage.seeded = 1; for (const key in stored) localStorage.setItem(key, stored[key]); }
window.extra = '${extra}'; await import('/tools/whats-new-fixture.jsx');</script>` }));
    await page.goto(`${base}/whats-new-test`);
    await page.waitForFunction(() => window.ready);
    return page;
  };
  const dialog = page => page.getByRole('dialog', { name: 'What’s new' });
  const saved = page => page.evaluate(() => JSON.parse(localStorage.getItem('tessera-changelog')));
  await mkdir('.tmp/whats-new', { recursive: true });

  let page = await open({ 'tessera-settings': '{}' });
  const version = await page.evaluate(() => window.releases[0].version);
  await expect(dialog(page)).toBeVisible();
  await expect(dialog(page).getByRole('heading', { level: 3 }).first()).toContainText(version);
  await page.screenshot({ path: '.tmp/whats-new/first.png' });
  await page.reload(); await page.waitForFunction(() => window.ready);
  await expect(dialog(page)).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog(page)).toHaveCount(0);
  expect(await saved(page)).toEqual({ seen: version, show: true });
  await page.reload(); await page.waitForFunction(() => window.ready); await page.waitForTimeout(900);
  await expect(dialog(page)).toHaveCount(0);
  console.log('PASS the notes appear after an update until they are closed, then never again for that version');

  page = await open({});
  await page.waitForTimeout(900);
  await expect(dialog(page)).toHaveCount(0);
  console.log('PASS a new installation shows nothing');

  page = await open({ 'tessera-changelog': '{"seen":"0.4.8","show":true}' });
  await expect(dialog(page)).toBeVisible();
  const headings = await dialog(page).getByRole('heading', { level: 3 }).allTextContents();
  expect(headings.at(-1)).toContain('0.4.9');
  expect(headings.length).toBeGreaterThan(3);
  await page.screenshot({ path: '.tmp/whats-new/skipped.png' });
  await dialog(page).getByRole('checkbox').check();
  await dialog(page).getByRole('button', { name: 'Done' }).click();
  expect(await saved(page)).toEqual({ seen: version, show: false });
  console.log('PASS skipped versions are all listed, and the checkbox turns it off');

  page = await open({ 'tessera-changelog': '{"seen":"0.4.8","show":false}' }, 'about');
  await expect(dialog(page)).toHaveCount(0);
  const about = page.getByRole('dialog', { name: 'TesaWorks' });
  await expect(about.locator('details[open]')).toHaveCount(1);
  await expect(about.locator('details[open] summary')).toContainText(version);
  await about.locator('summary', { hasText: '0.5.0' }).click();
  await expect(about.getByText('Faster terminals.')).toBeVisible();
  const toggle = about.getByRole('checkbox', { name: 'Show after updates' });
  await expect(toggle).not.toBeChecked();
  await toggle.check();
  expect(await saved(page)).toEqual({ seen: version, show: true });
  await page.screenshot({ path: '.tmp/whats-new/about.png' });
  console.log('PASS About lists every version and can turn it on again');

  page = await open({ 'tessera-settings': '{}' }, 'busy', { width: 420, height: 520 });
  await page.waitForTimeout(900);
  await expect(dialog(page)).toHaveCount(0);
  await page.evaluate(() => window.setBusy(false));
  await expect(dialog(page)).toBeVisible();
  await expect(dialog(page).getByRole('button', { name: 'Done' })).toBeInViewport();
  await page.screenshot({ path: '.tmp/whats-new/small.png' });
  console.log('PASS it waits for another dialog and fits a small window');
  expect(errors).toEqual([]);
} finally { await browser.close(); }
