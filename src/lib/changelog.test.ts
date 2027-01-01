import { expect, it, vi } from 'vitest';
import pkg from '../../package.json';
import { CHANGELOG_KEY, RELEASES, compareVersions, parseChangelog, readSaved, releasesSince } from './changelog';

const storage = (values: Record<string, string>) => ({ getItem: (key: string) => values[key] ?? null });

it('has notes for the version being released, newest first', () => {
  expect(RELEASES[0].version).toBe(pkg.version);
  for (const [i, release] of RELEASES.entries()) {
    expect(release.notes.length, release.version).toBeGreaterThan(0);
    if (i) expect(compareVersions(RELEASES[i - 1].version, release.version)).toBeGreaterThan(0);
  }
});

it('reads headings and notes, and joins a note written over two lines', () => {
  expect(parseChangelog('# Changelog\r\n\r\nIntro\r\n\r\n## 1.10.0 - 2027-02-03\r\n\r\n- **One.** First\r\n  and more\r\n- Two\r\n\r\n## 1.9.0 - 2027-01-01\r\n- Old\r\n')).toEqual([
    { version: '1.10.0', date: '2027-02-03', notes: ['**One.** First and more', 'Two'] },
    { version: '1.9.0', date: '2027-01-01', notes: ['Old'] },
  ]);
});

it('lists every skipped version, and nothing newer than the running one', () => {
  const releases = ['0.10.0', '0.9.1', '0.9.0', '0.8.0'].map(version => ({ version, date: '', notes: ['x'] }));
  const since = (seen: string, current: string) => releasesSince(seen, releases, current).map(r => r.version);
  expect(since('0.8.0', '0.9.1')).toEqual(['0.9.1', '0.9.0']);
  expect(since('0.9.1', '0.10.0')).toEqual(['0.10.0']);
  expect(since('0.10.0', '0.10.0')).toEqual([]);
  expect(since('0.10.0', '0.9.0')).toEqual([]);
});

it('starts silently on a new installation but not after an update', () => {
  expect(readSaved(storage({}), '0.6.0')).toEqual({ seen: '0.6.0', show: true });
  expect(readSaved(storage({ 'tessera-settings': '{}' }), '0.6.0')).toEqual({ seen: '0.5.2', show: true });
  expect(readSaved(storage({ [CHANGELOG_KEY]: '{"seen":"0.5.3","show":false}' }), '0.6.0')).toEqual({ seen: '0.5.3', show: false });
  expect(readSaved(storage({ [CHANGELOG_KEY]: 'broken', 'tessera-autosave': '{}' }), '0.6.0').seen).toBe('0.5.2');
});

it('remembers what was seen and whether to show it again', async () => {
  const values: Record<string, string> = { 'tessera-settings': '{}' };
  vi.stubGlobal('localStorage', { getItem: (k: string) => values[k] ?? null, setItem: (k: string, v: string) => { values[k] = v; } });
  vi.stubGlobal('__APP_VERSION__', pkg.version);
  const load = async () => { vi.resetModules(); return (await import('./changelog')).useChangelog; };
  let store = await load();
  expect(store.getState().news[0].version).toBe(pkg.version);
  // Closing the app without reading it keeps it for the next start.
  expect((await load()).getState().news.length).toBeGreaterThan(0);
  store.getState().dismiss(false);
  expect(JSON.parse(values[CHANGELOG_KEY])).toEqual({ seen: pkg.version, show: false });
  // Off: a later version is not shown, and turning it on does not bring it back.
  values[CHANGELOG_KEY] = '{"seen":"0.4.9","show":false}';
  store = await load();
  expect(store.getState().news).toEqual([]);
  store.getState().setShow(true);
  expect(JSON.parse(values[CHANGELOG_KEY])).toEqual({ seen: pkg.version, show: true });
  vi.unstubAllGlobals();
});
