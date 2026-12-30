// Start Vite on localhost:1420 and build the recovery_validation example first.
//   node tools/test-display-crash.mjs [--chat]     --chat also uses the real Claude for one short turn
// Kills this test's own WebView2 processes and checks that the window returns to
// the same running programs.
import { chromium, expect } from '@playwright/test';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const withChat = process.argv.includes('--chat');
const folder = mkdtempSync(join(tmpdir(), 'tesaworks-crash-'));
const typed = join(folder, 'typed.txt');
writeFileSync(typed, '');
// Asks the terminal questions at start, like a real TUI. A replay must not answer them again.
writeFileSync(join(folder, 'program.mjs'), `import { appendFileSync } from 'node:fs';
process.stdin.setRawMode(true); process.stdin.on('data', d => appendFileSync(${JSON.stringify(typed)}, JSON.stringify(d.toString()) + '\\n'));
process.stdout.write('\\x1b[?2004h\\x1b[c\\x1b[6nPROGRAM ' + process.pid + ' ığüşöç\\r\\n');
let n = 0; setInterval(() => process.stdout.write('tick ' + ++n + '\\r\\n'), 150);
`);
const port = 14000 + Math.floor(Math.random() * 2000);
const host = spawn(fileURLToPath(new URL('../src-tauri/target/debug/examples/recovery_validation.exe', import.meta.url)), [folder], {
  env: { ...process.env, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port}` }, stdio: ['ignore', 'ignore', 'pipe'] });
let log = '';
host.stderr.on('data', d => log += d);
let browser, page, last = '';
async function connect() {
  await expect.poll(async () => {
    try {
      browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`, { timeout: 2000 });
      page = browser.contexts().flatMap(c => c.pages()).find(p => p.url().includes('display-crash-fixture'));
      if (!page) { last = 'pages: ' + browser.contexts().flatMap(c => c.pages()).map(p => p.url()); return false; }
      last = await page.evaluate(() => `${location.href} | ${document.title} | ${document.readyState} | fixture ${!!window.fixture} term ${!!window.term}`);
      return last.endsWith('fixture true term true');
    } catch (error) { last = String(error).slice(0, 300); return false; }
  }, { timeout: 20000, intervals: [300] }).toBe(true).catch(error => { throw new Error(`${error.message}\nlast seen: ${last}`); });
}
const processes = async () => {
  const cdp = await browser.newBrowserCDPSession();
  return (await cdp.send('SystemInfo.getProcessInfo')).processInfo;
};
const text = () => page.evaluate(() => window.fixture.text());
const ticks = value => [...value.matchAll(/tick (\d+)/g)].map(m => Number(m[1]));

async function crash(type) {
  const before = await text(), ids = await page.evaluate(() => [window.fixture.terminal, window.fixture.chat]);
  const program = before.match(/PROGRAM (\d+)/)[1], answers = readFileSync(typed, 'utf8');
  const target = (await processes()).find(p => p.type === type);
  const old = page, began = Date.now();
  process.kill(target.id);
  await new Promise(resolve => setTimeout(resolve, 300));
  await browser.close().catch(() => {});
  await connect();
  expect(page).not.toBe(old);
  expect(await page.evaluate(() => window.fixture.rejoined)).toBe(true);
  expect(await page.evaluate(() => [window.fixture.terminal, window.fixture.chat])).toEqual(ids);
  await expect.poll(async () => Math.max(0, ...ticks(await text())), { timeout: 10000 }).toBeGreaterThan(Math.max(...ticks(before)) + 3);
  const after = await text(), numbers = ticks(after);
  expect([...after.matchAll(/PROGRAM (\d+) ığüşöç/g)].map(m => m[1])).toEqual([program]);
  // Every line exactly once and in order: nothing lost while there was no window, nothing doubled.
  expect(numbers).toEqual(numbers.map((_, i) => i + 1));
  expect(await page.evaluate(() => window.term.modes.bracketedPasteMode)).toBe(true);
  expect(readFileSync(typed, 'utf8')).toBe(answers);
  await page.evaluate(() => window.term.input('hello'));
  await expect.poll(() => readFileSync(typed, 'utf8').slice(answers.length).replace(/["\n]/g, '')).toContain('hello');
  expect(host.exitCode).toBeNull();
  console.log(`PASS after its ${type} process died, the window came back in ${((Date.now() - began) / 1000).toFixed(1)} s with the same running program`);
}

try {
  await connect();
  await expect.poll(async () => ticks(await text()).length, { timeout: 15000 }).toBeGreaterThan(5);
  const chat = () => page.evaluate(() => window.fixture.chatState());
  if (withChat) {
    await page.getByRole('textbox').last().fill('Use the AskUserQuestion tool to ask me one question, "Which drink?", with the options Tea and Coffee. Then reply with only my choice in capital letters.');
    await page.keyboard.press('Enter');
    await expect.poll(async () => (await chat())?.requests, { timeout: 45000 }).toBe(1);
  }
  await page.evaluate(() => window.fixture.save());
  await crash('browser');
  if (withChat) {
    await expect.poll(async () => (await chat())?.requests, { timeout: 10000 }).toBe(1);
    const state = await chat();
    expect(state.streaming).toBe(true);
    expect(state.messages).toContain('Use the AskUserQuestion tool');
    await page.locator('.control-option', { hasText: 'Coffee' }).click();
    await page.getByRole('button', { name: 'Answer', exact: true }).click();
    await expect.poll(async () => (await chat())?.streaming, { timeout: 45000 }).toBe(false);
    expect((await chat()).messages).toContain('COFFEE');
    console.log('PASS a Claude chat kept its open question, its history and its running turn');
  }
  await page.evaluate(() => window.fixture.save());
  await crash('renderer');
  await page.evaluate(() => window.fixture.invoke('fixture_exit')).catch(() => {});
} catch (error) {
  console.error('FAIL', String(error.stack || error).slice(0, 2500), '\n--- host\n' + log.slice(-1500));
  process.exitCode = 1;
} finally {
  await browser?.close().catch(() => {});
  await new Promise(resolve => setTimeout(resolve, 1500));
  if (host.exitCode === null) host.kill();
  try { rmSync(folder, { recursive: true, force: true, maxRetries: 8, retryDelay: 400 }); } catch { console.log(`left behind: ${folder}`); }
}
