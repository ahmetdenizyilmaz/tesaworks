import { beforeEach, expect, it, vi } from 'vitest';
import { claudeMdPath, readClaudeMd, saveClaudeMd } from './claudeMd';

const disk = vi.hoisted(() => new Map<string, string>());
vi.mock('@tauri-apps/api/path', () => ({ homeDir: async () => 'C:\\Users\\me', join: async (...parts: string[]) => parts.join('\\') }));
vi.mock('@tauri-apps/plugin-fs', () => ({
  exists: async (path: string) => [...disk.keys()].some(name => name === path || name.startsWith(path + '\\')),
  readTextFile: async (path: string) => disk.get(path),
  writeTextFile: async (path: string, text: string) => { disk.set(path, text); },
  mkdir: async (path: string) => { disk.set(path + '\\.', ''); },
}));
beforeEach(() => disk.clear());

it('uses the files that Claude Code reads', async () => {
  expect(await claudeMdPath('user')).toBe('C:\\Users\\me\\.claude\\CLAUDE.md');
  expect(await claudeMdPath('project', 'C:\\app')).toBe('C:\\app\\CLAUDE.md');
  expect(await claudeMdPath('project')).toBeNull();
  disk.set('C:\\app\\.claude\\CLAUDE.md', 'inner');
  expect(await readClaudeMd('project', 'C:\\app')).toEqual({ path: 'C:\\app\\.claude\\CLAUDE.md', saved: 'inner' });
  disk.set('C:\\app\\CLAUDE.md', 'main');
  expect((await readClaudeMd('project', 'C:\\app'))?.saved).toBe('main');
});

it('creates a missing file and folder, and then saves again', async () => {
  const file = (await readClaudeMd('user'))!;
  expect(file.saved).toBeNull();
  const first = await saveClaudeMd(file, 'hello');
  expect(first).toEqual({ file: { ...file, saved: 'hello' }, changed: false });
  expect((await saveClaudeMd(first.file, 'hello again')).changed).toBe(false);
  expect(disk.get(file.path)).toBe('hello again');
});

it('does not silently replace what somebody else wrote', async () => {
  disk.set('C:\\app\\CLAUDE.md', 'old');
  const file = (await readClaudeMd('project', 'C:\\app'))!;
  disk.set(file.path, 'written by an agent');
  const refused = await saveClaudeMd(file, 'mine');
  expect(refused.changed).toBe(true);
  expect(disk.get(file.path)).toBe('written by an agent');
  expect((await saveClaudeMd(refused.file, 'mine')).changed).toBe(false);
  expect(disk.get(file.path)).toBe('mine');
});
