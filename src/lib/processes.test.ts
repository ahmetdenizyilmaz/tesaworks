import { expect, it } from 'vitest';
import { formatAge, formatMemory, groupProcesses, idleServers, processTitle, serverUrl, type ProcessInfo } from './processes';

const now = 1_800_000_000_000;
const make = (patch: Partial<ProcessInfo> = {}): ProcessInfo => ({ pid: 1, started: now / 1000 - 7200, name: 'python.exe', command: 'python serve.py',
  cwd: 'C:\\work\\shop', memory: 13 * 1024 * 1024, depth: 2, panelId: 'a', kind: 'server', ports: [{ port: 4401, address: '127.0.0.1' }],
  connections: 0, tunnel: false, detached: false, knownOrigin: true, ...patch });

it('offers only unused, known, older servers for bulk stopping, never tunnels, tools or agents', () => {
  const list = [make({ pid: 1 }), make({ pid: 2, connections: 1 }), make({ pid: 3, tunnel: true }), make({ pid: 4, knownOrigin: false }),
    make({ pid: 5, started: now / 1000 - 60 }), make({ pid: 6, kind: 'tool' }), make({ pid: 7, kind: 'agent' }), make({ pid: 8, kind: 'process', ports: [] })];
  expect(idleServers(list, now).map(p => p.pid)).toEqual([1]);
});

it('builds a local address for each kind of listener and none for tunnels', () => {
  const at = (address: string) => serverUrl(make({ ports: [{ port: 80, address }] }));
  expect(at('127.0.0.1')).toBe('http://127.0.0.1:80/');
  expect(at('0.0.0.0')).toBe('http://127.0.0.1:80/');
  expect(at('::')).toBe('http://127.0.0.1:80/');
  expect(at('::1')).toBe('http://[::1]:80/');
  expect(at('192.168.1.5')).toBe('http://192.168.1.5:80/');
  expect(serverUrl(make({ tunnel: true }))).toBeNull();
  expect(serverUrl(make({ ports: [] }))).toBeNull();
});

it('names servers after their project folder', () => {
  expect(processTitle(make())).toBe('shop');
  expect(processTitle(make({ cwd: 'C:\\work\\shop\\_build' }))).toBe('shop');
  expect(processTitle(make({ cwd: 'C:\\work\\concepts\\f' }))).toBe('concepts/f');
  expect(processTitle(make({ cwd: '' }))).toBe('python');
  expect(processTitle(make({ cwd: 'C:' }))).toBe('python');
  expect(processTitle(make({ kind: 'process' }))).toBe('python');
});

it('groups by open panel and keeps leftovers of closed panels last', () => {
  const names = (id: string | null) => ({ a: 'Website', b: 'Shop' })[id ?? ''] ?? null;
  const groups = groupProcesses([make({ pid: 1, panelId: null, detached: true }), make({ pid: 2, panelId: 'closed', detached: true }),
    make({ pid: 3, panelId: null }), make({ pid: 4, panelId: 'b' }), make({ pid: 5 }), make({ pid: 6, panelId: 'b' })], names);
  expect(groups.map(g => [g.name, g.panelId, g.items.map(p => p.pid)])).toEqual([
    ['Shop', 'b', [4, 6]], ['Website', 'a', [5]], ['TesaWorks', null, [3]], ['No panel', null, [1, 2]]]);
  expect(groups[0].memory).toBe(26 * 1024 * 1024);
});

it('formats age and memory', () => {
  expect([20, 300, 7200, 3600 * 47, 3600 * 139].map(s => formatAge(now / 1000 - s, now))).toEqual(['just now', '5 min', '2 h', '47 h', '5 days']);
  expect([0, 13 * 1024 ** 2, 1.5 * 1024 ** 3].map(formatMemory)).toEqual(['1 MB', '13 MB', '1.5 GB']);
});
