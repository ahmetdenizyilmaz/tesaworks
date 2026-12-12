// Real React/SVG controls, synthetic history, isolated browser storage; no live panels.
import { chromium, expect } from '@playwright/test';
import { mkdir } from 'node:fs/promises';
await mkdir('.tmp/activity-bubble-appearance', { recursive: true });
const browser = await chromium.launch({ channel: 'msedge', headless: true });
const page = await browser.newPage({ viewport: { width: 1440, height: 1050 } });
page.setDefaultTimeout(15000);
page.setDefaultNavigationTimeout(60000);
const errors = [];
page.on('pageerror', error => { if (!error.message.includes('WebSocket closed')) errors.push(error.message); });
await page.route('**/bubble-appearance-test*', route => route.fulfill({ contentType: 'text/html', body: `<div id="root"></div>
<script type="module">import RefreshRuntime from '/@react-refresh'; RefreshRuntime.injectIntoGlobalHook(window); window.$RefreshReg$ = () => {}; window.$RefreshSig$ = () => type => type; window.__vite_plugin_react_preamble_installed__ = true;</script>
<script type="module" src="/tools/activity-fixture.jsx"></script>` }));
const options = () => page.getByRole('dialog', { name: 'Activity view options', exact: true });
const bubble = key => page.locator(`[data-activity-bubble="${key}"]`);
const radius = key => bubble(key).locator('.activity-bubble-disc').getAttribute('r').then(Number);
const names = () => page.locator('[data-activity-bubble][role="button"]').evaluateAll(nodes => Object.fromEntries(nodes.map(node => [node.dataset.activityBubble, node.querySelector('.activity-bubble-name').textContent])));
const backend = 'claude:claude-backend', tester = 'codex:codex-tests', reviewer = 'claude:claude-review';
try {
  await page.goto(`${process.argv[2] ?? 'http://127.0.0.1:1435'}/bubble-appearance-test`);
  await page.getByRole('button', { name: 'Bubbles', exact: true }).click();
  await expect(bubble(backend)).toContainText('Backend architect');
  expect(await radius(backend)).toBe(72);
  await page.getByRole('button', { name: 'Activity view options', exact: true }).click();
  await options().getByRole('checkbox', { name: 'Hide panel names', exact: true }).check();
  await options().getByRole('checkbox', { name: 'Size by total tokens (log scale)', exact: true }).check();
  await page.getByRole('button', { name: 'Close view options' }).click();
  const aliases = await names();
  expect(Object.values(aliases).every(name => /^Chat #\d+$/.test(name))).toBe(true);
  expect(new Set(Object.values(aliases)).size).toBe(3);
  for (const realName of ['Backend architect', 'Test engineer', 'Code review']) {
    expect(await page.locator('.activity-bubble-canvas').textContent()).not.toContain(realName);
    expect(await page.locator('.activity-bubble-canvas').evaluate(el => [...el.querySelectorAll('[aria-label]')].map(node => node.getAttribute('aria-label')).join(' '))).not.toContain(realName);
    expect(await page.getByRole('combobox', { name: 'Filter chat' }).textContent()).not.toContain(realName);
  }
  const backendSize = await radius(backend);
  expect(backendSize).toBeGreaterThan(await radius(tester));
  expect(await radius(tester)).toBeGreaterThan(await radius(reviewer));
  await expect(bubble(reviewer)).toContainText('Usage unavailable');
  await page.getByRole('textbox', { name: 'Search activity' }).fill(aliases[backend]);
  expect((await names())[backend]).toBe(aliases[backend]);
  expect(await radius(backend)).toBe(backendSize);
  await page.getByRole('textbox', { name: 'Search activity' }).fill('regression');
  await expect(bubble(tester)).toBeVisible();
  await page.getByRole('textbox', { name: 'Search activity' }).fill('Design a reliable');
  await expect(bubble(backend)).toContainText('140.0k');
  expect(await radius(backend)).toBe(backendSize);
  await page.getByRole('textbox', { name: 'Search activity' }).fill('');
  await expect(page.getByRole('slider', { name: 'Replay position' })).toHaveAttribute('max', '4');
  await page.getByRole('slider', { name: 'Replay position' }).fill('4');
  await expect(page.getByRole('slider', { name: 'Replay position' })).toHaveValue('4');
  await expect(page.locator('.activity-replay-position')).toHaveText('5 / 5');
  await page.getByRole('button', { name: 'Replay settings', exact: true }).click();
  await page.getByRole('combobox', { name: 'Connection trail' }).selectOption('60000');
  await page.getByRole('button', { name: 'Close replay settings' }).click();
  await expect(bubble(backend)).toContainText('140.0k');
  expect(await radius(backend)).toBe(backendSize);
  await page.getByRole('slider', { name: 'Replay position' }).fill('0');
  await expect(bubble(backend)).toContainText('120.0k');
  expect(await radius(backend)).toBeLessThan(backendSize);
  expect(await radius(tester)).toBe(64);
  await page.getByRole('button', { name: 'Live Follow', exact: true }).click();
  expect(await radius(backend)).toBe(backendSize);
  console.log('PASS random aliases across labels/tooltips/filter/search, logarithmic sizes, cumulative trails and replay growth');

  await page.evaluate(() => {
    const base = window.activityRecords[0];
    for (const [id, tokens] of [['large-chat', 3e9], ['cap-chat', 1e10], ['huge-chat', 12e9]]) {
      window.activityRecords.push({ ...base, id: id + '-turn', actor: { ...base.actor, id, name: id },
        startedAt: Date.now(), updatedAt: Date.now(), usage: { input: tokens, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 } });
    }
  });
  await expect(bubble('claude:huge-chat')).toBeVisible();
  expect(await radius('claude:large-chat')).toBeCloseTo(153.54, 2);
  expect(await radius('claude:cap-chat')).toBeCloseTo(164, 2);
  expect(await radius('claude:huge-chat')).toBe(await radius('claude:cap-chat'));
  await expect(bubble('claude:huge-chat')).toContainText('12.0B tokens');
  for (const [key, name] of Object.entries(aliases)) expect((await names())[key]).toBe(name);
  await page.getByRole('button', { name: 'Fit bubbles', exact: true }).click();
  await page.waitForTimeout(800);
  await page.screenshot({ path: '.tmp/activity-bubble-appearance/numbered-token-sizes.png' });
  await page.getByRole('button', { name: 'Activity view options', exact: true }).click();
  await options().getByRole('checkbox', { name: 'Size by total tokens (log scale)', exact: true }).uncheck();
  expect(await radius(backend)).toBe(72);
  expect(await radius('claude:huge-chat')).toBe(72);
  await options().getByRole('checkbox', { name: 'Size by total tokens (log scale)', exact: true }).check();
  await page.getByRole('button', { name: 'Close view options' }).click();
  // The normal Flow view still uses names, and aliases survive remounting Bubbles.
  await page.getByRole('button', { name: 'Flow', exact: true }).click();
  await expect(page.locator('.activity-lane-label').filter({ hasText: 'Backend architect' })).toBeVisible();
  await page.getByRole('button', { name: 'Bubbles', exact: true }).click();
  expect((await names())[backend]).toBe(aliases[backend]);
  await bubble(backend).focus(); await page.keyboard.press('Enter');
  await expect(page.locator('.activity-details h3')).toHaveText(aliases[backend]);
  await page.getByRole('button', { name: 'Close activity details', exact: true }).click();
  await page.reload();
  await page.getByRole('button', { name: 'Bubbles', exact: true }).click();
  for (const [key, name] of Object.entries(aliases)) expect((await names())[key]).toBe(name);
  expect(await radius(backend)).toBe(backendSize);
  console.log('PASS huge token cap, new chats without renumbering, equal-size toggle, details and preferences after reload');

  await page.setViewportSize({ width: 390, height: 900 });
  await page.getByRole('button', { name: 'Fit bubbles', exact: true }).click();
  await page.waitForTimeout(800);
  expect(await page.locator('.activity-bubble-canvas').evaluate(canvas => {
    const view = canvas.getBoundingClientRect();
    return [...canvas.querySelectorAll('.activity-bubble-disc')].every(disc => {
      const rect = disc.getBoundingClientRect();
      return rect.left >= view.left && rect.right <= view.right && rect.top >= view.top && rect.bottom <= view.bottom;
    });
  })).toBe(true);
  await page.getByRole('button', { name: 'Activity view options', exact: true }).click();
  await expect(options().getByRole('checkbox', { name: 'Hide panel names', exact: true })).toBeChecked();
  await expect(options().getByRole('checkbox', { name: 'Size by total tokens (log scale)', exact: true })).toBeChecked();
  await page.screenshot({ path: '.tmp/activity-bubble-appearance/narrow-options.png' });
  expect(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)).toBe(false);
  await options().getByRole('button', { name: 'Bubbles only', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Show controls', exact: true })).toBeVisible();
  expect(await names()).toEqual(aliases);
  await page.setViewportSize({ width: 1440, height: 1050 });
  await page.waitForTimeout(800);
  await page.screenshot({ path: '.tmp/activity-bubble-appearance/numbered-bubbles-only.png' });
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Activity view options', exact: true }).click();
  await options().getByRole('checkbox', { name: 'Hide panel names', exact: true }).uncheck();
  await expect(bubble(backend)).toContainText('Backend architect');
  expect(await radius(backend)).toBe(backendSize);
  await page.getByRole('button', { name: 'Close view options' }).click();
  await page.evaluate(() => {
    const samples = window.activityRecords.slice(0, 3), start = Date.now() - 10003 * 1000;
    window.activityRecords = Array.from({ length: 10003 }, (_, i) => ({ ...samples[i % 3], id: 'large-' + String(i).padStart(5, '0'),
      startedAt: start + i * 1000, updatedAt: start + i * 1000 }));
  });
  await page.getByRole('combobox', { name: 'Activity history size' }).selectOption('10000');
  await expect(page.locator('.activity-footer')).toContainText('10000 loaded records');
  await expect(bubble(backend).locator('title')).toContainText('400,080,000 recorded tokens');
  await expect(bubble(tester).locator('title')).toContainText('166,650,000 recorded tokens');
  expect(await radius(backend) - await radius(tester)).toBeGreaterThan(4);
  expect(await radius(backend)).toBeLessThan(164);
  await page.getByRole('slider', { name: 'Replay position' }).fill('0');
  await expect(bubble(backend)).toContainText('120.0k');
  await page.getByRole('slider', { name: 'Replay position' }).fill('9999');
  await expect(bubble(backend).locator('title')).toContainText('400,080,000 recorded tokens');
  expect(errors).toEqual([]);
  console.log('PASS narrow fit/options, bubbles-only labels, independent toggles, 10,000-event cumulative sizes and no runtime errors');
} catch (error) {
  await page.screenshot({ path: '.tmp/activity-bubble-appearance/failure.png', fullPage: true });
  throw error;
} finally { await browser.close(); }
