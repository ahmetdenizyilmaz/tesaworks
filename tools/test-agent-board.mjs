// Start Vite on localhost:1420 and build the board_validation example first.
// Uses a temporary SQLite database, two synthetic panels and their real MCP endpoint.
import { chromium, expect } from '@playwright/test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, writeFile, unlink, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const exe = fileURLToPath(
  new URL('../src-tauri/target/debug/examples/board_validation.exe', import.meta.url),
);
const folder = await mkdtemp(join(tmpdir(), 'tesaworks-board-'));
const errors = [];
let browser,
  page,
  child,
  debugPort = 10000 + Math.floor(Math.random() * 2000),
  stderr = '';
const invoke = (command, args = {}) =>
  page.evaluate(({ command, args }) => window.boardFixture.invoke(command, args), { command, args });
const sidebar = () => page.getByRole('button', {name: /^Agent Board( ·|$)/});
const badge = () => page.locator('.board-unread-badge');
const divider = () => page.getByRole('separator', { name: 'Resize sidebar' });
async function checkWidth(width) {
  await expect(divider()).toHaveAttribute('aria-valuenow', String(width));
  await expect(page.locator('.sidebar-drawer')).toHaveCSS('width', width + 'px');
}
async function dragDivider(delta, cancel = false) {
  const box = await divider().boundingBox();
  const x = box.x + box.width / 2, y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + delta, y, { steps: 5 });
  if (cancel) await page.keyboard.press('Escape');
  await page.mouse.up();
  await expect(divider()).not.toHaveAttribute('data-dragging', '');
}
async function checkDrawerResize() {
  await divider().dblclick();
  await checkWidth(280);
  const content = await page.locator('.sidebar-drawer-content').boundingBox();
  expect((await divider().boundingBox()).x).toBeGreaterThanOrEqual(content.x + content.width);
  await dragDivider(-150);
  await checkWidth(220);
  await divider().press('ArrowRight');
  await checkWidth(230);
  await dragDivider(200);
  await checkWidth(430);
  await dragDivider(-120, true);
  await checkWidth(430);
  const viewport = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
  await page.setViewportSize({ ...viewport, width: 520 });
  await checkWidth(360);
  await page.setViewportSize(viewport);
  await checkWidth(430);
  await page.getByTitle('Timeline (drag to workspace)').click();
  await checkWidth(430);
  await sidebar().click();
  await checkWidth(430);
}
async function checkViewMenu(enabled) {
  await page.getByRole('button', { name: 'View', exact: true }).click();
  const menu = page.locator('.menu-bar');
  await expect(menu.getByText('Activity & Token Flow')).toBeVisible();
  await expect(menu.getByText('Agent Board', { exact: true })).toHaveCount(enabled ? 1 : 0);
  await page.getByRole('button', { name: 'View', exact: true }).click();
}
async function launch(enabled = true) {
  child = spawn(exe, [folder], {
    windowsHide: true,
    stdio: ['ignore', 'ignore', 'pipe'],
    env: { ...process.env, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: '--remote-debugging-port=' + ++debugPort },
  });
  child.stderr.on('data', (d) => {
    stderr += d;
  });
  await expect
    .poll(
      async () => {
        try {
          return (await fetch('http://127.0.0.1:' + debugPort + '/json/version')).ok;
        } catch {
          return false;
        }
      },
      { timeout: 30000 },
    )
    .toBe(true);
  browser = await chromium.connectOverCDP('http://127.0.0.1:' + debugPort);
  await expect
    .poll(
      () => {
        page = browser
          .contexts()
          .flatMap((c) => c.pages())
          .find((p) => p.url().includes('board-fixture'));
        return !!page;
      },
      { timeout: 20000 },
    )
    .toBe(true);
  page.on('pageerror', (e) => errors.push(e.message));
  await expect(page.getByRole('button', {name:'Show settings'})).toBeVisible({ timeout: 30000 });
  if (enabled) await expect(sidebar()).toBeVisible();
  else await expect(sidebar()).toHaveCount(0);
}
async function close() {
  if (page) await invoke('fixture_exit').catch(() => {});
  if (browser) await browser.close().catch(() => {});
  if (child?.exitCode === null)
    await Promise.race([
      once(child, 'exit'),
      new Promise((r) => {
        const t = setTimeout(r, 2500);
        t.unref();
      }),
    ]);
  if (child?.exitCode === null) {
    child.kill();
    await once(child, 'exit').catch(() => {});
  }
  child = null;
  browser = null;
  page = null;
}
async function rpc(peer, method, params) {
  const res = await fetch(peer.url, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + peer.token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  expect(res.status).toBe(200);
  return (await res.json()).result;
}
async function call(peer, name, args = {}) {
  const r = await rpc(peer, 'tools/call', { name, arguments: args });
  return { error: r.isError, data: JSON.parse(r.content[0].text) };
}
try {
  await writeFile(join(folder, 'guide.md'), '# Board guide\n\n- First step\n- Second step\n');
  await writeFile(join(folder, 'check.txt'), 'Check the title bar.');
  await writeFile(join(folder, 'manual.pdf'), '%PDF-1.4\n');
  await launch();
  await checkViewMenu(true);
  const alpha = await invoke('fixture_peer', { id: 'alpha' }),
    beta = await invoke('fixture_peer', { id: 'beta' });
  const { tools } = await rpc(alpha, 'tools/list', {});
  for (const name of ['list_board_tags', 'post_to_board']) {
    expect(tools.find((tool) => tool.name === name)?.description).toContain('Agent Board');
  }
  expect((await call(alpha, 'list_board_tags')).data.tags.map((t) => t.name)).toEqual([
    'Doc',
    'Open',
    'Test',
  ]);
  const guide = await call(alpha, 'post_to_board', { tag: 'Doc', path: 'guide.md', title: 'Read the guide' });
  expect(guide.error).toBe(false);
  await expect(badge()).toHaveText('1');
  await sidebar().click();
  await expect(page.getByRole('region', { name: 'Agent Board', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Read the guide', exact: true })).toBeVisible();
  await expect(badge()).toHaveCount(0);
  // Who posted: plain text while its panel is closed, otherwise a way there.
  await expect(page.locator('.board-row-side .board-source')).toHaveText('Project alpha · codex');
  await expect(page.getByRole('button', { name: /^Go to panel/ })).toHaveCount(0);
  const alphaPanel = await page.evaluate(() => window.boardFixture.openAlpha());
  const goTo = page.getByRole('button', { name: 'Go to panel Codex · renamed alpha' });
  await expect(goTo).toHaveText('Codex · renamed alpha');
  const done = await page.getByRole('button', { name: 'Mark done Read the guide' }).boundingBox();
  if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT, scale: 'css' });
  await dragDivider(170);
  const wideDone = await page.getByRole('button', { name: 'Mark done Read the guide' }).boundingBox();
  expect((await goTo.boundingBox()).y).toBeGreaterThanOrEqual(wideDone.y + wideDone.height);
  expect(done.height).toBeGreaterThan(0);
  if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT.replace('.png', '-wide.png'), scale: 'css' });
  await goTo.click();
  await expect.poll(() => page.evaluate(() => window.boardFixture.where())).toEqual({ panel: alphaPanel, inFolder: true });
  await page.evaluate(() => window.boardFixture.leaveFolder());
  await checkDrawerResize();
  await sidebar().click();
  await expect(page.locator('.agent-board')).toHaveCount(0);
  await sidebar().click();
  await checkWidth(430);
  const guideline = page.getByText('Guides, documentation and reference material prepared for the user.');
  await expect(guideline).toBeVisible();
  await page.getByText('Posting guidelines', { exact: true }).click();
  await expect(guideline).toBeHidden();
  await page.getByText('Posting guidelines', { exact: true }).click();
  await expect(guideline).toBeVisible();
  await page.getByRole('button', { name: 'Preview Markdown' }).click();
  await expect(page.getByRole('heading', { name: 'Board guide' })).toBeVisible();
  await expect(page.getByRole('listitem')).toHaveCount(2);
  await page.getByRole('button', { name: 'Back', exact: true }).click();
  await page.getByRole('button', { name: 'Add board tab' }).click();
  await page.getByLabel('Tab name').fill('Review');
  await page.getByLabel('What should agents post here?').fill('Designs for sign-off');
  await page.getByRole('button', { name: 'Save tab' }).click();
  await expect(page.getByRole('button', { name: 'Review', exact: true })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  expect((await call(alpha, 'list_board_tags')).data.tags.at(-1).description).toBe('Designs for sign-off');
  expect(
    (await rpc(alpha, 'tools/list', {})).tools.find((t) => t.name === 'post_to_board').description,
  ).toContain('Designs for sign-off');
  const publish = async (peer, tag, path, title) => call(peer, 'post_to_board', { tag, path, title });
  expect((await publish(alpha, 'review', 'check.txt', 'Alpha review')).error).toBe(false);
  await expect(page.locator('.board-row')).toHaveCount(1);
  await expect(badge()).toHaveCount(0);
  await page.getByLabel('Filter by session').selectOption('codex:thread-alpha');
  expect((await publish(beta, 'Review', 'manual.pdf', 'Beta review')).error).toBe(false);
  await expect(badge()).toHaveText('1');
  await expect(page.locator('.board-row')).toHaveCount(1);
  await page.getByRole('button', { name: 'Mark done Alpha review' }).click();
  await expect(page.locator('.board-row')).toHaveClass(/is-done/);
  const retry = await publish(alpha, 'Review', 'check.txt', 'Alpha review');
  expect(retry.data.done).toBe(true);
  await page.getByLabel('Open only').check();
  await expect(page.locator('.board-row')).toHaveCount(0);
  await expect(badge()).toHaveText('1');
  await page.getByLabel('Filter by session').selectOption('');
  await expect(page.getByRole('button', { name: 'Beta review', exact: true })).toBeVisible();
  await expect(badge()).toHaveCount(0);
  await sidebar().click();
  await page.getByRole('button', { name: 'Show settings' }).click();
  await page.getByRole('button', { name: 'Edit Review' }).click();
  await page.getByLabel('Tab name').fill('Approval');
  await page.getByLabel('What should agents post here?').fill('Final sign-off');
  await page.getByRole('button', { name: 'Save tab' }).click();
  await expect(page.getByRole('button', { name: 'Edit Approval' })).toBeVisible();
  expect((await publish(alpha, 'Review', 'check.txt', 'old')).error).toBe(true);
  expect((await publish(beta, 'Approval', 'manual.pdf', 'Beta review')).error).toBe(false);
  expect((await call(alpha, 'post_to_board', { tag: 'Doc', path: 'guide.md', session: 'beta' })).error).toBe(
    true,
  );
  expect((await publish(alpha, 'Test', 'missing.md', 'missing')).error).toBe(true);
  expect((await publish(alpha, 'Open', 'program.exe', 'bad')).error).toBe(true);
  await expect(badge()).toHaveCount(0);
  expect((await publish(alpha, 'Test', 'check.txt', 'Manual test')).error).toBe(false);
  expect((await publish(beta, 'Open', 'manual.pdf', 'Supply icon')).error).toBe(false);
  await expect(badge()).toHaveText('2');
  const toggle = () => page.getByRole('switch', {name:'Enable Agent Board'});
  await expect(toggle()).toBeChecked();
  await toggle().click();
  await expect(toggle()).not.toBeChecked();
  await expect(sidebar()).toHaveCount(0);
  await expect(page.getByRole('button', {name:'Add tab'})).toHaveCount(0);
  await checkViewMenu(false);
  const disabledList = (await rpc(alpha, 'tools/list', {})).tools.map(t => t.name);
  expect(disabledList).not.toContain('post_to_board');
  expect(disabledList).not.toContain('list_board_tags');
  expect(disabledList).toContain('send_to_panel');
  expect((await rpc(alpha,'initialize',{})).instructions).not.toContain('post_to_board');
  expect((await call(alpha,'list_board_tags')).error).toBe(true);
  expect((await publish(alpha,'Doc','manual.pdf','Rejected')).data.error).toContain('disabled');
  await close();
  await launch(false);
  await page.getByRole('button', { name: 'Show settings' }).click();
  await expect(toggle()).not.toBeChecked();
  await toggle().click();
  await expect(toggle()).toBeChecked();
  await expect(badge()).toHaveText('2');
  await close();
  await launch();
  await expect(badge()).toHaveText('2');
  await sidebar().click();
  await expect(page.getByRole('button', {name:'Supply icon',exact:true})).toBeVisible();
  await checkWidth(430);
  await divider().dblclick();
  await checkWidth(280);
  await expect(badge()).toHaveText('1');
  await expect(page.getByRole('button', {name:'Test',exact:true}).locator('.board-tab-count')).toHaveText('1');
  await sidebar().click();
  await expect(page.getByRole('button', {name:'Manual test',exact:true})).toBeVisible();
  await expect(badge()).toHaveCount(0);
  await page.getByTitle('Open as panel in workspace').click();
  await expect(page.locator('.widget-panel .agent-board')).toBeVisible();
  const peer = await invoke('fixture_peer', { id: 'alpha' });
  await page.evaluate(() => window.boardFixture.focusOther());
  expect((await publish(peer, 'Doc', 'manual.pdf', 'Unfocused panel')).error).toBe(false);
  await expect(page.getByRole('button', {name:'Unfocused panel', exact:true})).toBeVisible();
  await expect(badge()).toHaveText('1');
  await sidebar().click();
  await expect(badge()).toHaveCount(0);
  expect((await publish(peer, 'Open', 'guide.md', 'Action needed')).error).toBe(false);
  await expect(badge()).toHaveText('1');
  await expect(page.getByRole('button', {name:'Doc',exact:true})).toHaveAttribute('aria-pressed','true');
  await sidebar().click();
  await expect(page.getByRole('button', {name:'Action needed',exact:true})).toBeVisible();
  await expect(badge()).toHaveCount(0);
  await invoke('board_set_enabled', { enabled: false });
  await expect(page.getByText('Agent Board is off')).toBeVisible();
  await expect(sidebar()).toHaveCount(0);
  await invoke('board_set_enabled', { enabled: true });
  await expect(sidebar()).toBeVisible();
  await page.evaluate(()=>window.boardFixture.enterFolder());
  await expect(page.locator('.agent-board')).toHaveCount(0);
  await sidebar().click();
  await expect(page.locator('.widget-panel .agent-board')).toBeVisible();
  await page.getByRole('button', { name: 'Approval', exact: true }).click();
  await expect(page.locator('.board-row')).toHaveCount(2);
  await expect(page.getByRole('button', { name: 'Reopen Alpha review' })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await page.getByRole('button', { name: 'Reopen Alpha review' }).click();
  await expect(page.getByRole('button', { name: 'Mark done Alpha review' })).toBeVisible();
  await unlink(join(folder, 'manual.pdf'));
  await page.getByRole('button', { name: 'Beta review', exact: true }).getByText(/manual\.pdf$/).click();
  await expect(page.getByRole('alert')).toContainText('missing or inaccessible');
  expect(errors).toEqual([]);
  console.log(
    'PASS sidebar resize, keyboard, cancel and reset, grouped focus, unread badges, enable switch, MCP discovery and rejection, live tag edits, document posts, preview, filters, retries, missing files and persistence across restarts',
  );
} catch (e) {
  await page?.screenshot({ path: join(tmpdir(), 'tesaworks-board-test.png'), scale: 'css', timeout: 3000 }).catch(() => {});
  console.error(stderr.slice(-1300));
  console.error(await page?.locator('body').innerText().catch(() => ''));
  throw e;
} finally {
  await close();
  await rm(folder, { recursive: true, force: true });
}
