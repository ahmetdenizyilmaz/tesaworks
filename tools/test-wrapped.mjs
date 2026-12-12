// Run Vite on localhost:1420 and build the wrapped_validation example first.
// Native WebView2, the actual Python collector and disk exports; only the save picker is substituted.
import { chromium, expect } from '@playwright/test';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, readFile, rm, readdir, rename } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

const root = await mkdtemp(join(tmpdir(), 'tesaworks-wrapped-'));
const stamp = new Date().toISOString();
const source = join(root, '.claude', 'projects', 'SECRET_PROJECT');
await mkdir(source, { recursive: true });
const entries = [];
for (let i = 0; i < 8; i++) {
  entries.push({
    type: 'user',
    timestamp: stamp,
    uuid: 'turn-' + i,
    sessionId: 'SECRET_CHAT_' + (i % 2),
    message: { content: 'PRIVATE_PROMPT ' + i },
  });
  entries.push({
    type: 'assistant',
    timestamp: stamp,
    sessionId: 'SECRET_CHAT_' + (i % 2),
    message: { id: 'answer-' + i, model: 'gpt-6.2-astra', usage: { input_tokens: 120, output_tokens: 20 } },
  });
}
await writeFile(join(source, 'SECRET_CHAT.jsonl'), entries.map((e) => JSON.stringify(e)).join('\n'));
execFileSync('python', [
  '-c',
  `import sqlite3, time, json, sys
db=sqlite3.connect(sys.argv[1]); db.execute("CREATE TABLE activity_records (kind,started_at,panel_id,data)")
db.execute("INSERT INTO activity_records VALUES (?,?,?,?)",("handoff", int(time.time()*1000),"SECRET_FROM",json.dumps({"target":{"id":"SECRET_TO","name":"PRIVATE_TITLE"},"status":"delivered","prompt":"PRIVATE_PROMPT"})))
db.commit()`,
  join(root, 'activity.db'),
]);
const port = 12000 + Math.floor(Math.random() * 3000);
const child = spawn(
  fileURLToPath(new URL('../src-tauri/target/debug/examples/wrapped_validation.exe', import.meta.url)),
  [root],
  {
    windowsHide: true,
    stdio: ['ignore', 'ignore', 'pipe'],
    env: {
      ...process.env,
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS:
        '--remote-debugging-port=' + port + ' --disable-background-timer-throttling',
    },
  },
);
let stderr = '',
  browser,
  page,
  offline;
child.stderr.on('data', (d) => (stderr += d));
const pendingExit = new Promise((r) => child.once('exit', r));
try {
  await expect
    .poll(
      async () => {
        try {
          return (await fetch('http://127.0.0.1:' + port + '/json/version')).ok;
        } catch {
          return false;
        }
      },
      { timeout: 35000 },
    )
    .toBe(true);
  browser = await chromium.connectOverCDP('http://127.0.0.1:' + port);
  await expect
    .poll(
      () => {
        page = browser
          .contexts()
          .flatMap((c) => c.pages())
          .find((p) => p.url().includes('wrapped-fixture'));
        return !!page;
      },
      { timeout: 20000 },
    )
    .toBe(true);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const launchers = page.getByRole('button', { name: 'Agentic Coding Wrapped', exact: true });
  await expect(launchers).toHaveCount(2, { timeout: 45000 });
  await expect(page.locator('.menu-bar-menu').last()).toContainText('Help');
  await page.locator('.wrapped-menu-action').click();
  await expect(page.getByLabel('Report language')).toHaveValue('en');
  for (const name of ['Last month', 'Last 3 months', 'Last 6 months', 'Last year']) {
    await page.getByRole('button', { name, exact: true }).click();
    await expect(page.getByRole('button', { name, exact: true })).toHaveAttribute('aria-pressed', 'true');
  }
  await page.getByRole('button', { name: 'Custom dates' }).click();
  await page.getByLabel('From', { exact: true }).fill('2001-01-01');
  await page.getByLabel('Through', { exact: true }).fill('2001-01-02');
  await page.getByRole('button', { name: 'Generate Wrapped' }).click();
  await expect(page.getByRole('alert')).toContainText('No recorded activity', { timeout: 30000 });
  await page.getByRole('button', { name: 'Close fixture panel' }).click();
  await page.locator('.wrapped-side-action').click();
  await page.getByRole('button', { name: 'Generate Wrapped' }).click();
  await expect(page.locator('.cw-stage')).toContainText('Messages', { timeout: 30000 });
  await expect(page.locator('.cw-stage')).toContainText('8');
  await page.getByRole('button', { name: 'Export HTML' }).click();
  await expect(page.locator('.cw-saved')).toBeVisible();
  const find = async (ext, lang) =>
    join(
      root,
      (await readdir(root)).find((s) => s.endsWith('.' + ext) && s.includes('_' + lang + '_')),
    );
  async function verifyHtml(lang, ratio, slideCount) {
    const path = await find('html', lang);
    const raw = await readFile(path, 'utf8');
    for (const secret of [
      'SECRET_CHAT',
      'PRIVATE_PROMPT',
      'SECRET_PROJECT',
      'SECRET_FROM',
      'SECRET_TO',
      'PRIVATE_TITLE',
    ])
      expect(raw).not.toContain(secret);
    offline ??= await chromium.launch({ channel: 'msedge', headless: true });
    const context = await offline.newContext({ offline: true });
    const doc = await context.newPage();
    await doc.goto(pathToFileURL(path).href);
    await expect(doc.locator('html')).toHaveAttribute('lang', lang);
    await expect(doc.locator('section')).toHaveCount(slideCount);
    await expect(doc.locator('section').first().locator('svg')).toHaveAttribute(
      'viewBox',
      ratio === 'wide' ? '0 0 960 540' : '0 0 540 960',
    );
    if (slideCount > 1) {
      await doc.locator('#next').click();
      await expect(doc.locator('output')).toContainText('2 /');
      await doc.keyboard.press('ArrowLeft');
      await expect(doc.locator('output')).toContainText('1 /');
    }
    await context.close();
    return raw;
  }
  const english = await verifyHtml('en', 'wide', 6);
  expect(english).toContain('#01');
  expect(english).toContain('marker-end');
  expect(english).not.toContain('Estimated API value');
  // Options-only changes should reuse the scan even if the source log rotates.
  await rename(join(source, 'SECRET_CHAT.jsonl'), join(source, 'archived.fixture'));
  await page.getByRole('button', { name: 'Configure' }).click();
  await page.getByRole('button', { name: /Advanced/ }).click();
  for (const cb of await page.getByRole('checkbox').all()) await cb.uncheck();
  await expect(page.getByRole('button', { name: 'Generate Wrapped' })).toBeDisabled();
  await page.getByRole('checkbox', { name: 'Chat bubbles', exact: true }).check();
  await page.getByRole('button', { name: 'Generate Wrapped' }).click();
  await expect(page.locator('.cw-stage')).toContainText('2 chats');
  async function video(lang, width, height) {
    await page.getByRole('button', { name: lang === 'en' ? 'Export video' : 'Video olarak kaydet' }).click();
    await expect(page.locator('.cw-saved')).toContainText('.webm', { timeout: 45000 });
    const file = await find('webm', lang);
    const meta = JSON.parse(
      execFileSync(
        'ffprobe',
        [
          '-v',
          'error',
          '-count_frames',
          '-select_streams',
          'v:0',
          '-show_entries',
          'stream=width,height,codec_name,nb_read_frames',
          '-of',
          'json',
          file,
        ],
        { encoding: 'utf8' },
      ),
    ).streams[0];
    expect([meta.width, meta.height]).toEqual([width, height]);
    expect(['vp8', 'vp9']).toContain(meta.codec_name);
    expect(Number(meta.nb_read_frames)).toBeGreaterThan(2);
  }
  await video('en', 1280, 720);
  await page.getByRole('button', { name: 'Configure' }).click();
  await page.getByLabel('Report language').selectOption('tr');
  await page.getByLabel('Slayt biçimi').selectOption('9:16');
  await page.getByRole('checkbox', { name: 'Sohbet sıralaması' }).check();
  await page.getByRole('button', { name: 'Wrapped oluştur' }).click();
  await expect(page.locator('.cw-stage')).toContainText('2 sohbet');
  await page.getByRole('button', { name: 'HTML olarak kaydet' }).click();
  await expect(page.locator('.cw-saved')).toContainText('.html');
  expect(await verifyHtml('tr', 'portrait', 2)).toContain('Sohbet sıralaması');
  await video('tr', 720, 1280);
  expect(errors).toEqual([]);
  console.log(
    'PASS native menu/sidebar, date presets and custom range, anonymous live stats, advanced selections, Turkish + English offline HTML, decoded portrait + landscape WebM.',
  );
} catch (e) {
  console.error(stderr.slice(-1200));
  console.error(
    await page
      ?.locator('body')
      .innerText()
      .catch(() => ''),
  );
  throw e;
} finally {
  if (page) await page.evaluate(() => window.exitFixture()).catch(() => {});
  await browser?.close().catch(() => {});
  await offline?.close().catch(() => {});
  if (child.exitCode === null) {
    await Promise.race([pendingExit, new Promise((r) => setTimeout(r, 1500))]);
    if (child.exitCode === null) child.kill();
  }
  await pendingExit;
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 450 });
}
