import { chromium, expect } from '@playwright/test';

const browser = await chromium.launch({ channel: 'msedge', headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 900, height: 720 } });
  const tip = 'ab'.repeat(20);
  let localCommit;
  let offline = false;
  await page.route('https://api.github.com/repos/ahmetdenizyilmaz/tesaworks/**', async route => {
    if (offline) return route.abort();
    const url = new URL(route.request().url());
    const match = url.pathname.match(/\/compare\/([0-9a-f]{40})\.\.\./);
    if (match) localCommit = match[1];
    return route.fulfill({ json: match ? { status: 'ahead', ahead_by: 3 } : { object: { sha: tip } } });
  });
  await page.goto(`${process.argv[2] ?? 'http://127.0.0.1:1420'}/tools/appearance-fixture.html`);
  const badge = page.getByRole('button', { name: 'View changes on GitHub main' });
  await badge.click();
  const about = page.getByRole('dialog', { name: 'TesaWorks' });
  await expect(about.getByRole('status')).toContainText('3 commits ahead');
  await about.getByRole('button', { name: 'View changes', exact: true }).click();
  const expected = `https://github.com/ahmetdenizyilmaz/tesaworks/compare/${localCommit}...${tip}`;
  await expect.poll(() => page.evaluate(url => window.calls.some(call =>
    call.command === 'plugin:shell|open' && call.args.path === url), expected)).toBe(true);
  const download = about.getByRole('button', {name:'Download & Update'});
  await expect(download).toBeVisible();
  await expect(about).toContainText('waits for your next launch');
  expect(await page.evaluate(() => window.calls.some(c => c.command === 'download_app_update'))).toBe(false);
  const intercept = async () => page.evaluate(() => {
    const api = window.__TAURI_INTERNALS__;
    const normal = api.invoke;
    window.downloads = [];
    api.invoke = async (cmd, args) => {
      if (cmd !== 'download_app_update') return normal(cmd, args);
      window.downloads.push(args.tip);
      if (window.downloads.length === 1) throw 'Windows build is still being prepared.';
      args.progress.onmessage(47);
      return new Promise(resolve => { window.completeUpdate = resolve; });
    };
  });
  await intercept();
  await download.click();
  await expect(about.getByRole('status')).toContainText('still being prepared');
  offline = true;
  await about.getByRole('button', { name: 'Check for updates' }).click();
  await expect(about.getByRole('status')).toContainText('Could not reach GitHub');
  await page.unroute('https://api.github.com/repos/ahmetdenizyilmaz/tesaworks/**');
  await page.route('https://api.github.com/repos/ahmetdenizyilmaz/tesaworks/**',
    route => route.fulfill({ json: { object: { sha: localCommit } } }));
  await about.getByRole('button', { name: 'Check for updates' }).click();
  await expect(about.getByRole('status')).toContainText('matches GitHub main');
  await expect(badge).toHaveCount(0);
  await expect(download).toHaveCount(0);
  await page.unroute('https://api.github.com/repos/ahmetdenizyilmaz/tesaworks/**');
  await page.route('https://api.github.com/repos/ahmetdenizyilmaz/tesaworks/**', route =>
    route.fulfill({ json: route.request().url().includes('/compare/')
      ? { status: 'ahead', ahead_by: 3 } : { object: { sha: tip } } }));
  await about.getByRole('button', { name: 'Check for updates' }).click();
  await download.click();
  await expect(about.getByRole('progressbar')).toHaveAttribute('value', '47');
  await about.getByRole('button', {name:'Done'}).click();
  await page.getByRole('button', {name:'Downloading 47%'}).click();
  await expect(download).toHaveCount(0);
  await expect(about.getByRole('progressbar')).toHaveAttribute('value', '47');
  await page.evaluate(() => window.completeUpdate());
  await expect(about.getByRole('status')).toContainText('next time you launch');
  await expect(download).toHaveCount(0);
  const restart = about.getByRole('button', {name:'Restart now'});
  await expect(restart).toBeEnabled();
  await about.getByRole('button', {name:'Done'}).click();
  await page.getByRole('button', {name:'Update ready'}).click();
  await expect(about.getByRole('status')).toContainText(tip.slice(0, 7));
  expect(await page.evaluate(() => window.downloads)).toEqual([tip, tip]);
  expect(await page.evaluate(() => window.calls.filter(c => /restart|relaunch|process\|exit|window\|close/.test(c.command)))).toEqual([]);
  await page.reload();
  await page.evaluate(tip => {
    const api = window.__TAURI_INTERNALS__;
    const normal = api.invoke;
    api.invoke = (cmd, args) => cmd === 'pending_app_update' ? Promise.resolve(tip) : normal(cmd, args);
  }, tip);
  await page.getByRole('button', {name:'Update ready'}).click();
  await expect(about.getByRole('status')).toContainText(tip.slice(0, 7));
  await expect(download).toHaveCount(0);
  // Restart: ordinary close after the flag, never before a busy panel is accepted.
  const watchCommands = () => page.evaluate(() => {
    const api = window.__TAURI_INTERNALS__;
    const normal = api.invoke;
    window.commands = [];
    api.invoke = async (cmd, args) => {
      window.commands.push(cmd);
      if (cmd === 'restart_when_closed' || cmd === 'plugin:window|close') return null;
      if (cmd === 'download_app_update') return null;
      return normal(cmd, args);
    };
  });
  const closing = () => page.evaluate(() => window.commands.filter(c => /restart|window.close|download/.test(c)));
  await watchCommands();
  await restart.click();
  await expect(about.getByRole('status')).toContainText('Restarting TesaWorks');
  await expect.poll(closing).toEqual(['restart_when_closed', 'plugin:window|close']);

  // One click updates and restarts; unsent text makes it ask first.
  await page.reload();
  await watchCommands();
  await page.getByRole('button', { name: 'View changes on GitHub main' }).click();
  await page.evaluate(async () => {
    const { useInstanceStore } = await import('/src/store/instanceStore.ts');
    const { setPanelDraft } = await import('/src/hooks/usePanelDraft.ts');
    window.draftPanel = 'restart-draft';
    useInstanceStore.setState({ instances: new Map([['restart-draft', { id: 'restart-draft', name: 'Notes', status: 'idle', config: { cwd: 'C:/fixture', panelView: 'chat' } }]]) });
    window.draft = pending => setPanelDraft(window.draftPanel, 'text', pending ? 'unsent' : '');
    window.draft(true);
  });
  await about.getByRole('button', { name: 'Update & Restart' }).click();
  await expect(about.getByRole('alert')).toContainText('Unsent text would be lost in: Notes');
  expect(await closing()).toEqual(['download_app_update']);
  if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT });
  await about.getByRole('button', { name: 'Not now' }).click();
  await expect(about.getByRole('alert')).toHaveCount(0);
  await restart.click();
  await about.getByRole('button', { name: 'Restart anyway' }).click();
  await expect.poll(closing).toEqual(['download_app_update', 'restart_when_closed', 'plugin:window|close']);
  console.log('PASS main notice, comparison, offline retry, manual update, progress across dialog close, next-launch readiness, restart after a warning');
} finally {
  await browser.close();
}
