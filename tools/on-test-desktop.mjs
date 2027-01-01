// Runs a native window test on a Windows desktop of its own. Even a hidden test
// window can take the keyboard from whoever is working on this computer.
//   node tools/on-test-desktop.mjs test-wrapped.mjs [arguments...]
// test-music-native.mjs does not pass there: Windows then lists no media player.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, openSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const self = fileURLToPath(import.meta.url), tools = fileURLToPath(new URL('.', import.meta.url));
const [test, ...args] = process.argv.slice(2);
if (process.env.TESSERA_TEST_DESKTOP) {
  // The new desktop passes no output on, so it goes through a file.
  const log = openSync(process.env.TESSERA_TEST_DESKTOP, 'w');
  process.exit(spawnSync(process.execPath, [join(tools, test), ...args], { stdio: ['ignore', log, log] }).status ?? 1);
}
if (!test) throw new Error('Name a test, such as test-wrapped.mjs');
const folder = mkdtempSync(join(tmpdir(), 'tesaworks-test-')), log = join(folder, 'log.txt');
const { status } = spawnSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(tools, 'run-on-test-desktop.ps1'),
  process.execPath, self, test, ...args], { stdio: 'inherit', env: { ...process.env, TESSERA_TEST_DESKTOP: log } });
try { process.stdout.write(readFileSync(log)); } catch { /* it never started */ }
rmSync(folder, { recursive: true, force: true });
process.exit(status ?? 1);
