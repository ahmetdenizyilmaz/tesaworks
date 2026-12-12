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
  offline = true;
  await about.getByRole('button', { name: 'Check for updates' }).click();
  await expect(about.getByRole('status')).toContainText('Could not reach GitHub');
  await page.unroute('https://api.github.com/repos/ahmetdenizyilmaz/tesaworks/**');
  await page.route('https://api.github.com/repos/ahmetdenizyilmaz/tesaworks/**',
    route => route.fulfill({ json: { object: { sha: localCommit } } }));
  await about.getByRole('button', { name: 'Check for updates' }).click();
  await expect(about.getByRole('status')).toContainText('matches GitHub main');
  await expect(badge).toHaveCount(0);
  console.log('PASS startup notice, commit comparison link, offline retry and current-build status');
} finally {
  await browser.close();
}
