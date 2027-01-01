// npm run dev, then node tools/test-chat-controls.mjs [http://127.0.0.1:1420]
// Stop, permission cards, scrolling and the keyboard while a reply arrives.
import { chromium, expect } from '@playwright/test';
const browser = await chromium.launch({ channel: 'msedge', headless: true });
const page = await browser.newPage({ viewport: { width: 1500, height: 900 } });
const errors = [];
page.on('pageerror', e => { if (!e.message.includes('WebSocket closed')) errors.push(e.message); });
await page.route('**/chat-controls-test', route => route.fulfill({ contentType: 'text/html', body: `<div id="root"></div>
<script type="module">import RefreshRuntime from '/@react-refresh'; RefreshRuntime.injectIntoGlobalHook(window); window.$RefreshReg$ = () => {}; window.$RefreshSig$ = () => type => type; window.__vite_plugin_react_preamble_installed__ = true;</script>
<script type="module" src="/tools/lost-text-fixture.jsx"></script>` }));
const focus = id => page.evaluate(id => window.layout.getState().setFocused(id), id);
const tile = id => page.locator(`[data-panel-id="${id}"]`);
const event = (id, event) => page.evaluate(([id, event]) => window.chats.getState().processEvent(id, event), [id, event]);
const reply = (id, n) => event(id, { type: 'assistant', message: { id: `m${n}`, role: 'assistant', model: 'x', content: [{ type: 'text', text: `Reply ${n}\n\n${'Some more text. '.repeat(60)}` }] } });
const calls = command => page.evaluate(command => window.calls.filter(c => c.command === command).map(c => c.args), command);
const scroller = id => tile(id).locator('.chat-messages');
const left = id => scroller(id).evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight);
const wheelUp = async id => { const b = await scroller(id).boundingBox(); await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2); await page.mouse.wheel(0, -60); await page.waitForTimeout(250); };
try {
  await page.goto(`${process.argv[2] || 'http://127.0.0.1:1420'}/chat-controls-test`, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await focus('one');
  const box = tile('one').locator('textarea'), stop = tile('one').getByRole('button', { name: 'Stop', exact: true });
  await box.fill('count', { timeout: 60000 });
  await expect(stop).toHaveCount(0);
  await box.press('Enter');
  await stop.click();
  expect(await calls('stream_control_request')).toEqual([{ id: 'one', subtype: 'interrupt', payload: null }]);
  await expect(stop).toBeDisabled();
  await event('one', { type: 'result', subtype: 'error_during_execution', is_error: true });
  await expect(tile('one').getByText('Stopped', { exact: true })).toBeVisible();
  await expect(tile('one').getByText(/Turn failed/)).toHaveCount(0);
  await expect(stop).toHaveCount(0);
  // The next turn can still fail for real.
  await box.fill('again'); await box.press('Enter');
  await event('one', { type: 'result', subtype: 'error_during_execution', is_error: true });
  await expect(tile('one').getByText(/Turn failed/)).toHaveCount(1);
  console.log('PASS Stop ends a turn of a Claude chat, and a stopped turn is not shown as a failure');

  await event('one', { type: 'control_request', request_id: 'q1', request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'dir' } } });
  const card = tile('one').locator('.control-card');
  await page.evaluate(() => { window.hold.stream_control_response = true; });
  await card.getByRole('button', { name: 'Allow', exact: true }).click();
  await expect(card.getByRole('button', { name: 'Allow', exact: true })).toBeDisabled();
  await page.evaluate(() => { const done = window.hold.stream_control_response; delete window.hold.stream_control_response; done('the pipe is closed'); });
  await expect(tile('one').getByText(/Your answer did not reach Claude: .*the pipe is closed/)).toBeVisible();
  await expect(card.getByRole('button', { name: 'Allow', exact: true })).toBeEnabled();
  await card.getByRole('button', { name: 'Allow', exact: true }).click();
  await expect(card).toHaveCount(0);
  console.log('PASS a permission card stays until the answer has arrived');

  for (let n = 1; n <= 12; n++) await reply('one', n);
  await expect.poll(() => left('one')).toBeLessThan(8);
  await wheelUp('one');
  const before = await scroller('one').evaluate(el => el.scrollTop);
  for (let n = 13; n <= 15; n++) await reply('one', n);
  await page.waitForTimeout(700);
  expect(Math.abs(await scroller('one').evaluate(el => el.scrollTop) - before)).toBeLessThan(3);
  await tile('one').getByTitle('Scroll to bottom (Ctrl+End)').click();
  await expect.poll(() => left('one')).toBeLessThan(8);
  await reply('one', 16);
  await page.waitForTimeout(300);
  await expect.poll(() => left('one')).toBeLessThan(8);
  console.log('PASS one step up stays there while a reply streams; back at the end it follows again');

  // Long conversations draw only what is on screen, with a list of their own.
  await page.evaluate(() => window.chats.getState().initSession('two'));
  await page.evaluate(() => window.chats.getState().seedHistory('two', Array.from({ length: 520 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: `Message ${i}\n\nmore text` }))));
  await focus('two');
  await expect(tile('two').getByText('Message 519')).toBeVisible({ timeout: 15000 });
  await expect.poll(() => left('two')).toBeLessThan(8);
  await page.waitForTimeout(600);
  await wheelUp('two'); await wheelUp('two');
  await page.waitForTimeout(400);
  const place = await left('two');
  expect(place).toBeGreaterThan(50);
  for (let n = 1; n <= 3; n++) { await reply('two', n); await page.waitForTimeout(200); }
  await page.waitForTimeout(600);
  expect(await left('two')).toBeGreaterThan(place);
  console.log('PASS the same in a conversation of more than 500 messages');

  await page.evaluate(() => {
    window.instances.setState(s => ({ instances: new Map(s.instances).set('llm', { id: 'llm', name: 'API', color: '#4a9eff', status: 'running',
      config: { cwd: '.', model: 'm', systemPrompt: '', llmConfig: { provider: 'openai', model: 'm', baseUrl: 'http://127.0.0.1:1', systemPrompt: '' } } }) }));
    window.layout.getState().addPanel('llm', 'llm');
  });
  const chat = tile('llm').locator('textarea');
  await expect(chat).toBeFocused();
  await chat.fill('hello'); await chat.press('Enter');
  await expect.poll(() => calls('llm_send_message').then(c => c.length)).toBe(1);
  await chat.pressSequentially('my next question');
  await chat.press('Enter');
  await expect(chat).toHaveValue('my next question');
  expect((await calls('llm_send_message')).length).toBe(1);
  for (let n = 0; n < 6; n++) await page.evaluate(() => window.llm.getState().appendChunk('llm', 'A line of the reply.\n\n'.repeat(12)));
  await expect.poll(() => left('llm')).toBeLessThan(8);
  await wheelUp('llm');
  const at = await scroller('llm').evaluate(el => el.scrollTop);
  await page.evaluate(() => window.llm.getState().appendChunk('llm', 'More.\n\n'.repeat(12)));
  await page.waitForTimeout(400);
  expect(Math.abs(await scroller('llm').evaluate(el => el.scrollTop) - at)).toBeLessThan(3);
  // Somebody types in another place while the reply ends.
  await page.evaluate(() => { const input = document.createElement('input'); input.id = 'elsewhere'; input.style.cssText = 'position:fixed;top:0;left:0;z-index:99999'; document.body.append(input); input.focus(); });
  await page.evaluate(() => window.llm.getState().finishStreaming('llm'));
  await page.waitForTimeout(200);
  await expect(page.locator('#elsewhere')).toBeFocused();
  await expect(chat).toHaveValue('my next question');
  console.log('PASS an API chat keeps what is typed during a reply, can be scrolled, and leaves the keyboard alone');
  expect(errors).toEqual([]);
} catch (error) {
  console.error(errors);
  throw error;
} finally { await browser.close(); }
