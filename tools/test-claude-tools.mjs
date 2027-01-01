// npm run dev, then node tools/test-claude-tools.mjs [http://127.0.0.1:1420]
import { chromium, expect } from '@playwright/test';
import { mkdir } from 'node:fs/promises';
const browser = await chromium.launch({ channel: 'msedge', headless: true });
const page = await browser.newPage({ viewport: { width: 1200, height: 900 } });
const errors = [];
page.on('pageerror', e => { if (!e.message.includes('WebSocket closed')) errors.push(e.message); });
await page.route('**/claude-tools-test', route => route.fulfill({ contentType: 'text/html', body: `<div id="root"></div>
<script type="module">import RefreshRuntime from '/@react-refresh'; RefreshRuntime.injectIntoGlobalHook(window); window.$RefreshReg$ = () => {}; window.$RefreshSig$ = () => type => type; window.__vite_plugin_react_preamble_installed__ = true;</script>
<script type="module" src="/tools/claude-tools-fixture.jsx"></script>` }));
const calls = command => page.evaluate(command => window.calls.filter(c => c.command === command).map(c => c.args), command);
const config = name => page.evaluate(name => [...window.instances.getState().instances.values()].find(i => i.name === name).config.claudeTools, name);
try {
  await page.goto(`${process.argv[2] || 'http://127.0.0.1:1420'}/claude-tools-test`, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.getByRole('button', { name: /Claude tools/ }).click({ timeout: 60000 });
  const colab = page.getByRole('group', { name: 'colab-mcp', exact: true }), tickets = page.getByRole('group', { name: 'tickets', exact: true });
  await expect(colab.getByRole('radio', { name: 'Every panel in C:/work/voice' })).toBeChecked();
  await expect(tickets.getByRole('radio', { name: 'Every panel' })).toBeChecked();
  await expect(colab.getByRole('checkbox')).toHaveCount(0);

  await colab.getByRole('radio', { name: 'Only these panels' }).click();
  await expect(colab.getByRole('status')).toContainText('No panel has it now');
  expect(await calls('claude_tools_limit')).toEqual([{ name: 'colab-mcp', folder: 'C:/work/voice', limited: true }]);
  // Only Claude panels that are really in the workspace, with their folder.
  await expect(colab.getByRole('checkbox')).toHaveCount(2);
  await colab.getByRole('checkbox', { name: 'Voice train · Speech' }).check();
  await expect(colab.getByRole('status')).toHaveCount(0);
  expect([await config('Voice train'), await config('Other chat')]).toEqual([['colab-mcp'], undefined]);
  await mkdir('.tmp/claude-tools', { recursive: true });
  await page.screenshot({ path: '.tmp/claude-tools/settings.png' });
  console.log('PASS a tool server is limited to the chosen Claude panel');

  // The choice belongs to the panel, whatever it is called and after a restart.
  await page.evaluate(() => { window.instances.getState().setName('train', 'Renamed'); window.reopen(); });
  await expect(colab.getByRole('checkbox', { name: 'Renamed · Speech' })).toBeChecked();
  expect(await page.evaluate(() => window.instances.getState().instances.has('train'))).toBe(false);
  await page.evaluate(() => { window.calls.length = 0; window.groups.getState().enterGroup(window.group); });
  await expect.poll(async () => (await calls('pty_spawn')).map(a => a.claudeTools)).toEqual([['colab-mcp']]);
  console.log('PASS the choice survives renaming and a restart, and reaches the started terminal');

  await page.evaluate(() => { window.failLimit = 'Claude is changing its settings right now.'; });
  await tickets.getByRole('radio', { name: 'Only these panels' }).click();
  await expect(page.getByRole('alert')).toContainText('Claude is changing its settings');
  await expect(tickets.getByRole('radio', { name: 'Every panel' })).toBeChecked();
  await page.evaluate(() => { window.failLimit = ''; });
  await colab.getByRole('radio', { name: 'Every panel in C:/work/voice' }).click();
  await expect(colab.getByRole('checkbox')).toHaveCount(0);
  await expect(page.getByRole('alert')).toHaveCount(0);
  expect((await calls('claude_tools_limit')).at(-1)).toEqual({ name: 'colab-mcp', folder: 'C:/work/voice', limited: false });
  console.log('PASS a failed change is shown and nothing is pretended; a server returns to every panel');
  expect(errors).toEqual([]);
} finally { await browser.close(); }
