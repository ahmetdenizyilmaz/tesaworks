// Run Vite on localhost:1420 and build the wrapped_validation example first. Then:
//   node tools/on-test-desktop.mjs test-wrapped.mjs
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
for i in range(15):
    for status, stamp in [("delivered", time.time()), ("queued", time.time()), ("failed", time.time()), ("delivered", 1)]:
        data={"actor":{"provider":"claude","model":"fable"},"target":{"id":"SECRET_TO"+str(i),"name":"PRIVATE_TITLE","provider":"antigravity","model":"gemini-4-neon-high"},"status":status,"prompt":"PRIVATE_PROMPT"}
        db.execute("INSERT INTO activity_records VALUES (?,?,?,?)",("handoff", int(stamp*1000),"SECRET_FROM",json.dumps(data)))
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
  const shortcut = page.locator('.wrapped-menu-action');
  await expect(shortcut).toHaveCSS('font-style', 'normal');
  await expect(shortcut.locator('svg')).toBeVisible();
  expect(await shortcut.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  await page.locator('.wrapped-menu-action').click();
  await expect(page.locator('.cw-heading em')).toHaveCSS('font-style', 'normal');
  // Measure using the fonts actually available in WebView2, including labels
  // wider than a whole column and localized numbers that share the same row.
  const overlaps = await page.evaluate(async () => {
    const { slideSvg } = await import('/src/components/wrapped/artwork.ts');
    const { makeStory, sections } = await import('/src/components/wrapped/story.ts');
    const report = {
      start: '2026-11-14', end: '2026-12-13',
      models: [{ agent: 'Claude Code', model: 'long-model-id-'.repeat(6), counts: [9e9, 5e9, 24e9, 1e9], cost: 24567.21 }],
      hours: { Codex: [0, 75649] }, days: {}, chats: [], chatCount: 10001,
      longest: { words: 54321 }, largest: null, replayed: 987654321, handoffs: null,
    };
    const box = document.createElement('div');
    box.style.cssText = 'position:fixed;visibility:hidden';
    document.body.append(box);
    const errors = [];
    for (const aspect of ['16:9', '9:16']) for (const lang of ['en', 'tr']) {
      const story = makeStory(report, sections.map(s => s[0]), lang, aspect);
      story.slides.forEach((slide, i) => {
        box.innerHTML = slideSvg(story, i);
        if (slide.id === 'tokens') {
          const expected = lang === 'en' ? 'Top 0.00113%' : 'İlk %0,00113';
          if (!box.textContent.includes(expected) || /#\d|worldwide|rank|dünya|sıralama/i.test(box.textContent))
            errors.push([aspect, lang, slide.title, box.textContent]);
        }
        box.querySelectorAll('.cw-copy,.cw-art').forEach(el => el.style.animation = 'none');
        const labels = [...box.querySelectorAll('text')].map(el => el.getBoundingClientRect());
        labels.forEach((a, k) => {
          for (const b of labels.slice(k + 1)) {
            if (a.x + 1 < b.x + b.width && b.x + 1 < a.x + a.width &&
                a.y + 1 < b.y + b.height && b.y + 1 < a.y + a.height)
              errors.push([aspect, lang, slide.title, k]);
          }
        });
      });
    }
    box.remove();
    return errors;
  });
  expect(overlaps).toEqual([]);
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
  const through = page.getByLabel('Through', {exact: true});
  const today = await through.getAttribute('max');
  await through.fill(today);
  await page.getByLabel('From', {exact: true}).fill(today);
  await page.getByRole('button', { name: 'Generate Wrapped' }).click();
  await page.getByRole('button', { name: 'Token usage', exact: true }).click();
  await expect(page.locator('.cw-stage')).toContainText('1.12K/day');
  await expect(page.locator('.cw-stage')).toContainText('1 day');
  await page.getByRole('button', { name: 'Close fixture panel' }).click();
  await page.locator('.wrapped-side-action').click();
  // Leave the folder in the same event loop turn that starts the native scan.
  await page.evaluate(() => {
    document.querySelector('.coding-wrapped form').requestSubmit();
    window.enterFixture();
  });
  await expect(page.locator('.coding-wrapped')).toHaveCount(0);
  await page.evaluate(() => window.exitFolder());
  await expect(page.locator('.cw-stage')).toContainText('Your coding story', { timeout: 30000 });
  await page.getByRole('button', { name: 'Messages', exact: true }).click();
  async function changeFolder() {
    await page.evaluate(() => window.enterFixture());
    await expect(page.locator('.coding-wrapped')).toHaveCount(0);
    await page.evaluate(() => window.exitFolder());
    await expect(page.locator('.cw-stage')).toBeVisible();
  }
  await changeFolder();
  await expect(page.locator('.cw-stage')).toContainText('Messages');
  await expect(page.locator('.cw-stage')).toContainText('8');
  await expect(page.locator('.cw-story output')).toHaveText('2 / 8');
  // Use the actual WebView2 fullscreen element and the self-contained file
  // player. Starting on a paused middle slide catches accidental resets.
  async function checkPresentation(view, lang, native = false) {
    const story = view.locator('.cw-story');
    const toggle = story.locator('.cw-fullscreen');
    const output = story.locator('output');
    const savedPosition = await output.textContent();
    const fullscreen = () => story.evaluate(el => el.ownerDocument.fullscreenElement === el);
    const isTurkish = lang === 'tr';
    await expect(toggle).toHaveAccessibleName(isTurkish ? 'Tam ekran' : 'Full screen');
    await toggle.click();
    await expect.poll(fullscreen).toBe(true);
    await expect(toggle).toHaveAccessibleName(isTurkish ? 'Tam ekrandan çık' : 'Exit full screen');
    if (native) {
      await expect.poll(() => view.evaluate(async () => {
        const { getCurrentWindow } = await import('/node_modules/@tauri-apps/api/window.js');
        return getCurrentWindow().isFullscreen();
      })).toBe(true);
    }
    await expect(output).toHaveText(savedPosition);
    await expect.poll(() => story.locator('.cw-stage').evaluate(el => {
      const box = el.getBoundingClientRect();
      return box.x === 0 && box.y === 0 && Math.abs(box.width - innerWidth) < 1 && Math.abs(box.height - innerHeight) < 1;
    })).toBe(true);
    await view.keyboard.press('ArrowRight');
    await expect(output).not.toHaveText(savedPosition);
    await view.keyboard.press('ArrowLeft');
    await expect(output).toHaveText(savedPosition);
    await view.keyboard.press('Space');
    await expect(story.locator('.cw-play')).toContainText(isTurkish ? 'Duraklat' : 'Pause');
    await view.keyboard.press('Space');
    await expect(story.locator('.cw-play')).toContainText(isTurkish ? 'Oynat' : 'Play');
    await view.keyboard.press('Escape');
    await expect.poll(fullscreen).toBe(false);
    await expect(output).toHaveText(savedPosition);
    await story.locator('.cw-stage').dblclick();
    await expect.poll(fullscreen).toBe(true);
    await toggle.click();
    await expect.poll(fullscreen).toBe(false);
    await expect(output).toHaveText(savedPosition);
  }
  await checkPresentation(page, 'en', true);
  await page.getByRole('button', { name: 'Save slide' }).click();
  await expect(page.locator('.cw-saved')).toContainText('.png');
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
      await checkPresentation(doc, lang);
      await doc.keyboard.press('ArrowLeft');
      await expect(doc.locator('output')).toContainText('1 /');
    }
    await context.close();
    return raw;
  }
  const png = await readFile(await find('png', 'en'));
  expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([1920, 1080]);
  const english = await verifyHtml('en', 'wide', 8);
  expect(english).not.toMatch(/Model estimate|Jellyfish/);
  expect(english).toContain('/day');
  expect(english).toContain('Below 1st percentile');
  expect(english).not.toContain('#01');
  const captions = english.replace(/<\/text><text [^>]*>/g, ' ');
  expect(captions).toContain('Your busiest chat was with GPT');
  expect(captions).toContain('16 panels exchanged messages');
  expect(captions).toContain('handled 30 of those messages');
  expect(english.match(/data-icon="claude"/g)).toHaveLength(1);
  expect(english.match(/data-icon="gemini"/g)).toHaveLength(15);
  expect(english.match(/marker-end=/g)).toHaveLength(15);
  expect(english).not.toContain('Estimated API value');
  // Options-only changes should reuse the scan even if the source log rotates.
  await rename(join(source, 'SECRET_CHAT.jsonl'), join(source, 'archived.fixture'));
  await page.getByRole('button', { name: 'Configure' }).click();
  await page.getByRole('button', { name: /Advanced/ }).click();
  const comparison = page.getByRole('checkbox', { name: 'Estimate my token usage percentile' });
  await expect(comparison).toBeChecked();
  await expect(page.locator('.cw-comparison output')).toContainText('12.67M/day');
  await expect(page.locator('.cw-comparison')).not.toContainText('Jellyfish');
  await comparison.uncheck();
  await page.getByRole('button', { name: 'Generate Wrapped' }).click();
  await page.getByRole('button', { name: 'Token usage', exact: true }).click();
  await expect(page.locator('.cw-stage')).not.toContainText('Below 1st percentile');
  await expect(page.locator('.cw-stage')).toContainText('/day');
  await page.getByRole('button', { name: 'Configure' }).click();
  await comparison.check();
  await page.getByRole('checkbox', { name:'Token usage', exact:true }).uncheck();
  await expect(comparison).toHaveCount(0);
  for (const cb of await page.getByRole('checkbox').all()) await cb.uncheck();
  await expect(page.getByRole('button', { name: 'Generate Wrapped' })).toBeDisabled();
  await page.getByRole('checkbox', { name: 'Chat bubbles', exact: true }).check();
  await page.getByRole('button', { name: 'Generate Wrapped' }).click();
  await expect(page.locator('.cw-stage')).toContainText('2 chats');
  async function video(lang, width, height) {
    await page.getByRole('button', { name: lang === 'en' ? 'Export video' : 'Video olarak kaydet' }).click();
    await expect(page.locator('.cw-status')).toContainText('WebM');
    await changeFolder();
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
  await page.getByRole('checkbox', { name: 'Token kullanımı', exact: true }).check();
  await page.getByRole('button', { name: 'Wrapped oluştur' }).click();
  await page.getByRole('button', { name: 'Sohbet balonları', exact: true }).click();
  await expect(page.locator('.cw-stage')).toContainText('2 sohbet');
  await checkPresentation(page, 'tr', true);
  await page.getByRole('button', { name: 'HTML olarak kaydet' }).click();
  await expect(page.locator('.cw-saved')).toContainText('.html');
  const turkish = await verifyHtml('tr', 'portrait', 5);
  expect(turkish).toContain('Sohbet sıralaması');
  expect(turkish).not.toMatch(/Model tahmini|Jellyfish/);
  expect(turkish).toContain('/gün');
  await video('tr', 720, 1280);
  expect(errors).toEqual([]);
  console.log(
    'PASS native menu/sidebar, periods, anonymous story, folder switches during scan, fullscreen controls, playback and recording, PNG, Turkish + English offline HTML, decoded portrait + landscape WebM.',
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
