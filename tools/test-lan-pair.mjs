// Two real TesaWorks computers on this PC: pairing, shared folders, restart, a
// new address, Disconnect and Forget. Start Vite on localhost:1420 and build the
// lan_validation example first. Everything stays on the loopback address, with
// identities, settings and profiles of its own. About a minute.
import { chromium, expect } from '@playwright/test';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const shots = join(root, '.tmp/lan-pair');
mkdirSync(shots, { recursive: true });
const folder = mkdtempSync(join(tmpdir(), 'tesaworks-lan-'));
const base = 14000 + Math.floor(Math.random() * 1000) * 4;
const running = new Map();

async function start(name, port, debug, fresh = false) {
  const host = spawn(join(root, 'src-tauri/target/debug/examples/lan_validation.exe'), [join(folder, name), name, String(port)], {
    env: { ...process.env, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${debug}` }, stdio: 'ignore' });
  running.set(name, { host, debug });
  await expect.poll(async () => { try { return (await fetch(`http://127.0.0.1:${debug}/json/version`)).ok; } catch { return false; } }, { timeout: 30000 }).toBe(true);
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${debug}`);
  running.set(name, { host, debug, browser });
  let page;
  await expect.poll(() => !!(page = browser.contexts().flatMap(c => c.pages()).find(p => p.url().includes('lan-pair-fixture'))), { timeout: 20000 }).toBe(true);
  const ready = () => page.waitForFunction(() => !!window.fixture?.show, null, { timeout: 60000, polling: 100 });
  await ready();
  if (fresh) { await page.evaluate(() => localStorage.clear()); await page.reload(); await ready(); }
  return page;
}
async function stop(name) {
  const { host, debug, browser } = running.get(name) ?? {};
  running.delete(name);
  if (!host) return;
  const gone = new Promise(resolve => host.once('exit', resolve));
  await browser?.contexts()[0]?.pages()[0]?.evaluate(() => { void window.fixture.invoke('fixture_exit'); }).catch(() => {});
  setTimeout(() => host.kill(), 5000).unref();
  await gone;
  await browser?.close().catch(() => {});
  // Its WebView2 process ends a moment later. A new start would still find the old one.
  await expect.poll(() => fetch(`http://127.0.0.1:${debug}/json/version`).then(() => true, () => false), { timeout: 15000 }).toBe(false);
}
const tree = page => page.evaluate(() => window.fixture.tree());
const shows = (page, expected, timeout = 8000) => expect.poll(() => tree(page), { timeout }).toEqual(expected);
const online = (page, expected, timeout = 8000) =>
  expect.poll(() => page.evaluate(() => window.fixture.lan().status?.peers.map(peer => peer.connected)), { timeout }).toEqual(expected);

try {
  let [owner, viewer] = await Promise.all([start('owner', base, base + 2, true), start('viewer', base + 1, base + 3, true)]);
  const ids = await owner.evaluate(() => {
    const { folder, panel, groups } = window.fixture;
    const work = folder('Work'), a = panel('a'), empty = folder('Empty');
    const b = panel('b', work), deep = folder('Deep', work), c = panel('c', deep);
    groups().setGroupColor(work, '#ff8800');
    return { work, deep, empty, a, b, c };
  });

  const asked = viewer.evaluate(address => window.fixture.lan().requestPair(address), `127.0.0.1:${base}`);
  await expect.poll(() => viewer.evaluate(() => window.fixture.lan().found?.name)).toBe('owner');
  await viewer.evaluate(() => window.fixture.lan().answerFound(true));
  const prompt = owner.getByRole('dialog', { name: 'Connection request' });
  await expect(prompt).toContainText('viewer');
  await prompt.getByRole('button', { name: 'Approve' }).click();
  const ownerId = await asked;
  await shows(viewer, [['owner', [['Work', ['b', ['Deep', ['c']]]], 'a']]]);
  const colour = () => viewer.evaluate(() => [...window.fixture.groups().groups.values()].find(g => g.id.startsWith('lan:') && g.childIds.length === 2)?.color);
  expect(await colour()).toBe('#ff8800');
  expect(await tree(owner), 'the other computer shares nothing').toEqual([['viewer', []]]);
  console.log('PASS after pairing the folders appear nested, in order, in their colour, without the empty one');

  await viewer.evaluate(() => window.fixture.show('panels'));
  const group = await viewer.evaluate(() => [...window.fixture.groups().groups.values()].find(g => g.remotePeerId && !g.parentId).id);
  const enter = id => viewer.evaluate(id => { window.fixture.groups().enterGroup(id); }, id);
  await enter(group);
  const tab = name => viewer.locator('.tab-item').filter({ hasText: name });
  await expect(tab('Work')).toBeVisible();
  await expect(tab('a')).toBeVisible();
  await enter(`lan:${ownerId}:${ids.work}`);
  await expect(tab('Deep')).toBeVisible();
  await viewer.screenshot({ path: join(shots, 'inside-folder.png') });
  await owner.evaluate(({ work, a, deep }) => {
    const { groups, folder, panel } = window.fixture;
    groups().renameGroup(work, 'Job');
    groups().movePanelToLevel(a, work);
    groups().movePanelToLevel(deep, null);
    panel('d', folder('New', work));
  }, ids);
  await shows(viewer, [['owner', [['Job', ['b', 'a', ['New', ['d']]]], ['Deep', ['c']]]]]);
  await expect(tab('New')).toBeVisible();
  await expect(tab('Deep')).toHaveCount(0);
  await expect(viewer.locator('.group-breadcrumb')).toContainText('Job');
  console.log('PASS a rename, a move and a new folder show up by themselves inside the open folder');

  await tab('New').getByRole('button', { name: 'Close remote group locally' }).click();
  const closed = [['owner', [['Job', ['b', 'a']], ['Deep', ['c']]]]];
  await shows(viewer, closed);
  expect(await owner.evaluate(() => [...window.fixture.groups().groups.values()].some(g => g.name === 'New' && g.childIds.length === 1))).toBe(true);
  await viewer.evaluate(() => window.fixture.show('settings'));
  await expect(viewer.getByRole('button', { name: 'Restore closed panels (1)' })).toBeVisible();
  await stop('viewer');
  await online(owner, [false]);
  viewer = await start('viewer', base + 1, base + 3);
  await online(viewer, [true]);
  await shows(viewer, closed);
  await viewer.evaluate(() => window.fixture.show('settings'));
  await viewer.getByRole('button', { name: 'Restore closed panels (1)' }).click();
  await shows(viewer, [['owner', [['Job', ['b', 'a', ['New', ['d']]]], ['Deep', ['c']]]]]);
  console.log('PASS a folder closed here stays open there, and closed here after a restart, until it is restored');

  await owner.evaluate(() => window.fixture.show('settings'));
  await owner.getByTitle('Disconnect').click();
  await online(viewer, [false]);
  await shows(viewer, [['owner', [['Job', ['b', 'a', ['New', ['d']]]], ['Deep', ['c']]]]]);
  await viewer.evaluate(() => { window.fixture.connected.length = 0; });
  await owner.evaluate(() => { window.fixture.errors.length = 0; });
  await new Promise(resolve => setTimeout(resolve, 12_000)); // two rounds of reconnecting
  expect(await viewer.evaluate(() => window.fixture.connected.includes(true)), 'it must not flicker').toBe(false);
  expect(await owner.evaluate(() => window.fixture.errors)).toEqual([]);
  await owner.getByTitle('Reconnect').click();
  await online(viewer, [true]);
  await expect(prompt).toHaveCount(0);
  console.log('PASS after Disconnect the other computer stays out quietly, and Reconnect needs no new approval');

  // Someone is writing in a terminal, so a message from the other computer waits. Then the terminal is closed.
  const terminal = page => page.evaluate(async () => {
    const id = window.fixture.panel('T', null, 'terminal');
    await window.fixture.invoke('fixture_terminal', { id });
    return id;
  });
  const text = (page, id) => page.evaluate(id => window.fixture.invoke('pty_get_buffer', { id }), id);
  const busy = await terminal(owner), sender = await terminal(viewer);
  await owner.evaluate(id => window.fixture.invoke('pty_write', { id, data: 'half a sentence' }), busy);
  const remote = `lan:${ownerId}:${busy}`;
  await expect.poll(() => viewer.evaluate(id => window.fixture.lan().status.peers[0].panels.some(p => id.endsWith(p.id)), remote)).toBe(true);
  await new Promise(resolve => setTimeout(resolve, 1500)); // the viewer's own list
  const sent = await viewer.evaluate(([from, to]) => window.fixture.invoke('fixture_send', { from, to, message: 'Is the build ready?' }), [sender, remote]);
  expect(sent).toMatchObject({ accepted: true, delivered: false, status: 'queued' });
  expect(await text(viewer, sender)).not.toContain('delivered');
  await owner.evaluate(id => window.fixture.invoke('pty_kill', { id }), busy);
  await expect.poll(async () => (await text(viewer, sender)).replace(/\s+/g, ' '), { timeout: 10_000 }).toContain('has NOT been delivered');
  expect(await text(viewer, sender)).toContain('Is the build ready?');
  console.log('PASS the sender hears that its waiting message was lost with the closed terminal');

  await owner.getByTitle('Forget this computer and remove its subgroup').click();
  await online(viewer, [false]);
  await online(owner, []);
  await viewer.evaluate(() => window.fixture.show('settings'));
  await viewer.getByTitle('Reconnect').click();
  await expect(prompt).toContainText('viewer', { timeout: 15000 });
  await prompt.getByRole('button', { name: 'Approve' }).click();
  await online(viewer, [true]);
  await online(owner, [true]);
  console.log('PASS a forgotten computer can ask again with Reconnect');

  // The computer that is normally called comes back at another address, so the
  // caller finds nobody there. Stop the one with the higher id.
  const viewerId = await viewer.evaluate(() => window.fixture.lan().status.deviceId);
  const [moved, other, peer] = ownerId > viewerId ? ['owner', viewer, 'viewer'] : ['viewer', owner, 'owner'];
  await stop(moved);
  await online(other, [false]);
  // The port stands for the address here. Both are saved the same way.
  await start(moved, base + 4, moved === 'owner' ? base + 2 : base + 3);
  await online(other, [true], 45_000);
  const saved = JSON.parse(readFileSync(join(folder, peer, 'lan-peers.json'), 'utf8'));
  expect(saved.peers.map(p => p.address)).toEqual([`127.0.0.1:${base + 4}`]);
  console.log('PASS a computer with a new address is found again and its address is saved');
} finally {
  for (const name of [...running.keys()]) await stop(name);
  rmSync(folder, { recursive: true, force: true });
}
