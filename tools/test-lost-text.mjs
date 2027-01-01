// npm run dev, then node tools/test-lost-text.mjs [http://127.0.0.1:1420]
import { chromium, expect } from '@playwright/test';
const browser = await chromium.launch({ channel: 'msedge', headless: true });
const context = await browser.newContext({ viewport: { width: 1500, height: 900 } });
const errors = [];
context.on('page', p => p.on('pageerror', e => { if (!e.message.includes('WebSocket closed')) errors.push(e.message); }));
const page = await context.newPage();
await page.route('**/lost-text-test', route => route.fulfill({ contentType: 'text/html', body: `<div id="root"></div>
<script type="module">import RefreshRuntime from '/@react-refresh'; RefreshRuntime.injectIntoGlobalHook(window); window.$RefreshReg$ = () => {}; window.$RefreshSig$ = () => type => type; window.__vite_plugin_react_preamble_installed__ = true;</script>
<script type="module" src="/tools/lost-text-fixture.jsx"></script>` }));
const focus = id => page.evaluate(id => window.layout.getState().setFocused(id), id);
const tile = id => page.locator(`[data-panel-id="${id}"]`);
const box = id => tile(id).locator('textarea');
const sent = command => page.evaluate(command => window.calls.filter(c => c.command === command).map(c => c.args), command);
const endTurn = id => page.evaluate(id => window.chats.getState().setStreaming(id, false), id);
try {
  await page.goto(`${process.argv[2] || 'http://127.0.0.1:1420'}/lost-text-test`, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await focus('one');
  await box('one').fill('first', { timeout: 60000 });
  await box('one').press('Enter');
  await box('one').fill('second');
  await box('one').press('Enter');
  await box('one').fill('not sent yet');
  await box('one').evaluate(node => {
    const data = new DataTransfer();
    data.items.add(new File([new Uint8Array([1, 2, 3])], 'shot.png', { type: 'image/png' }));
    node.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  });
  await expect(tile('one').locator('.image-chip')).toHaveCount(1);
  expect((await sent('save_chat_image'))[0].projectDir).toBe('C:\\work\\one');
  await focus('two');
  await expect(box('one')).toHaveCount(0);
  await endTurn('one');
  await expect.poll(async () => (await sent('stream_send_message')).map(a => a.message)).toEqual(['first', 'second']);
  await focus('one');
  await expect(box('one')).toHaveValue('not sent yet');
  await expect(tile('one').locator('.image-chip')).toHaveCount(1);
  await endTurn('one');
  await box('one').press('Enter');
  await expect.poll(async () => (await sent('stream_send_message')).at(-1).images?.length).toBe(1);
  await expect(tile('one').locator('.image-chip')).toHaveCount(0);
  console.log('PASS queued messages, images and text of a Claude chat survive clicking another panel');

  await focus('codex');
  await page.evaluate(() => { window.hold.codex_send = true; });
  await box('codex').fill('question');
  await box('codex').press('Enter');
  await expect(box('codex')).toHaveValue('');
  await box('codex').pressSequentially('next');
  await page.evaluate(() => window.hold.codex_send());
  await expect.poll(async () => (await sent('codex_send')).map(a => a.text)).toEqual(['question']);
  await page.waitForTimeout(200);
  await expect(box('codex')).toHaveValue('next');
  await page.evaluate(() => { window.hold.codex_send = true; });
  await box('codex').press('Enter');
  await expect(box('codex')).toHaveValue('');
  await box('codex').pressSequentially('more');
  await page.evaluate(() => window.hold.codex_send('not connected'));
  await expect(box('codex')).toHaveValue('next\nmore');
  console.log('PASS text typed while Codex takes a message is kept, and a message that failed comes back');

  await focus('one');
  const popup = page.waitForEvent('popup');
  await page.evaluate(() => window.windows.detachPanel('one'));
  const child = await popup;
  await page.evaluate(() => window.windows.movePanelToWindow('two', window.workspaces.getState().windows[0]));
  await expect(child.locator('.mosaic-tile')).toHaveCount(2);
  await child.locator('.detached-tab').first().click();
  await child.locator('textarea').first().click();
  for (let turn = 0; turn < 2; turn++) {
    await child.keyboard.press('Control+Tab');
    await expect.poll(() => child.evaluate(() => {
      const active = document.querySelector('.detached-tab-active')?.dataset.tabId;
      return !!active && document.activeElement?.matches('textarea') && document.activeElement.closest('[data-panel-id]')?.dataset.panelId === active;
    })).toBe(true);
  }
  console.log('PASS Ctrl+Tab in a separate window moves the keyboard as well');

  await child.locator('textarea').first().fill('typed before F5');
  for (let again = 0; again < 2; again++) {
    await child.reload();
    await expect(child.locator('.mosaic-tile')).toHaveCount(2);
    await expect(child.locator('textarea').first()).toHaveValue('typed before F5');
    await expect.poll(() => child.evaluate(() => document.documentElement.dataset.workspaceWindow ?? '')).not.toBe('');
  }
  await expect(page.locator('[data-panel-id="codex"]')).toBeVisible();
  console.log('PASS a separate window that loads again shows its panels and their text');

  await page.evaluate(() => window.openDialog('claude-md', 'C:\\work\\one'));
  const project = page.getByRole('textbox', { name: 'Project CLAUDE.md' }), dialog = page.locator('.dialog');
  await expect(project).toHaveValue('project rules');
  await project.fill('new rules');
  await project.press('Control+s');
  await expect.poll(() => page.evaluate(() => window.files['C:\\work\\one\\CLAUDE.md'])).toBe('new rules');
  expect(await page.evaluate(() => window.savedWorkspace)).toBe(0);
  await dialog.getByRole('button', { name: 'User (~/.claude)' }).click();
  await page.getByRole('textbox', { name: 'User CLAUDE.md' }).fill('for all');
  await page.evaluate(() => { window.failWrite = true; });
  await dialog.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(dialog.getByRole('alert')).toContainText('Access is denied');
  await page.mouse.click(5, 5);
  await expect(page.getByRole('textbox', { name: 'User CLAUDE.md' })).toHaveValue('for all');
  await page.evaluate(() => { window.failWrite = false; });
  await dialog.getByRole('button', { name: 'Save', exact: true }).click();
  await expect.poll(() => page.evaluate(() => window.files['C:\\Users\\me\\.claude\\CLAUDE.md'])).toBe('for all');
  await expect(dialog.getByRole('alert')).toHaveCount(0);
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();
  await page.evaluate(() => window.openDialog('claude-md'));
  await dialog.getByRole('button', { name: 'Project', exact: true }).click();
  await expect(dialog).toContainText('Click a panel first');
  console.log('PASS both CLAUDE.md files open, save and show errors; Ctrl+S saves only the file');

  await page.evaluate(() => window.openDialog('settings'));
  for (const gone of ['Permissions', 'Environment', 'Commands', 'Proxy', 'Storage']) await expect(dialog.locator('.dialog-tab', { hasText: gone })).toHaveCount(0);
  await dialog.locator('.dialog-tab', { hasText: 'Hooks' }).click();
  await expect(dialog.getByRole('listitem')).toHaveText(['Stopplay-sound done']);
  await dialog.getByRole('button', { name: 'Open settings file' }).click();
  expect(await sent('open_claude_settings')).toHaveLength(1);
  console.log('PASS settings show only pages that work; hooks are listed as Claude stores them');
  expect(errors).toEqual([]);
} finally { await browser.close(); }
