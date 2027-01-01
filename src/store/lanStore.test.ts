import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { closeRemoteGroup, closeRemotePanel, restoreRemotePanels, revealRemoteGroup, syncRemoteGroups, initLanBridge, useLanStore, type LanIdentity, type LanStatus, type RemotePanelInfo } from './lanStore';
import { useGroupStore } from './groupStore';
import { useLayoutStore } from './layoutStore';
import type { SharedFolders } from '../lib/sharedFolders';
import { closePanel } from '../lib/panelCleanup';
import { focusShortcutPanel } from '../lib/panelShortcuts';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => undefined) }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }));
const { storage } = vi.hoisted(() => {
  const data = new Map<string, string>();
  const storage = { getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value); },
    removeItem: (key: string) => { data.delete(key); } };
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { localStorage: storage } });
  return { storage };
});
const panel: RemotePanelInfo = { id: 'terminal-1', name: 'Terminal', kind: 'terminal', provider: 'claude',
  cwd: 'C:/test', status: 'running', busy: false, awaitingUser: false, reachable: true, model: null };
const status = (panels: RemotePanelInfo[], connected = true, registryReady = true): LanStatus => ({
  sharing: true, deviceId: 'local', name: 'Local', fingerprint: '', port: 43721, addresses: [], pendingRequests: [],
  peers: [{ deviceId: 'peer', name: 'Other PC', address: '192.168.1.2', connected, registryReady, panels }],
});
beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  useLayoutStore.setState({ tabOrder: [], panelTypes: {}, panelRects: new Map(), layoutConfig: null, focusedId: null, activeTabId: null, maximizedId: null });
  useGroupStore.getState().restoreGroups(new Map());
  useGroupStore.setState({ groups: new Map() });
  useLanStore.setState({ status: null, hiddenPanelIds: [], hiddenPeerIds: [], outgoing: null, error: null });
});
afterEach(async () => { await vi.runOnlyPendingTimersAsync(); vi.useRealTimers(); });
/** The computer at the address, as it answers before anybody is asked. */
const identity = (known: LanIdentity['known'] = 'paired'): LanIdentity =>
  ({ deviceId: 'peer', name: 'Other PC', address: '192.168.1.2', fingerprint: 'ABCD-1234', known });
const remoteGroup = () => [...useGroupStore.getState().groups.values()].find(g => g.remotePeerId === 'peer')!;

it('does not replace negotiated input capability with an older connection reply', async () => {
  let finish!: (value: LanStatus) => void;
  vi.mocked(invoke).mockResolvedValueOnce(identity()).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const connecting = useLanStore.getState().requestPair('192.168.1.2');
  await vi.advanceTimersByTimeAsync(0);
  useLanStore.getState().setStatus({ ...status([{ ...panel, terminalInput: true }]), revision: 12 });
  finish({ ...status([], true, false), revision: 11 });
  expect(await connecting).toBe('peer');
  expect(useLanStore.getState().status?.peers[0]).toMatchObject({ registryReady: true, panels: [{ terminalInput: true }] });
});

it('does not lose an incoming approval prompt to a delayed status response', () => {
  const request = { requestId: 'new-request', deviceId: 'new-pc', name: 'New PC', address: '192.168.1.3', fingerprint: '1234', receivedAt: 1 };
  useLanStore.getState().setStatus({ ...status([]), revision: 2, pendingRequests: [request] });
  useLanStore.getState().setStatus({ ...status([]), revision: 1 });
  expect(useLanStore.getState().status?.pendingRequests).toEqual([request]);
});

it('rechecks native status when an event is missed and preserves operation errors', async () => {
  vi.mocked(invoke).mockResolvedValue({ ...status([], false), revision: 1 });
  const stop = await initLanBridge();
  try {
    expect(useLanStore.getState().status?.peers[0].connected).toBe(false);
    const request = { requestId: 'missed-event', deviceId: 'new-pc', name: 'New PC', address: '192.168.1.3', fingerprint: '1234', receivedAt: 1 };
    vi.mocked(invoke).mockResolvedValue({ ...status([{ ...panel, terminalInput: true }]), revision: 2, pendingRequests: [request] });
    useLanStore.getState().setError('The previous request was declined');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(useLanStore.getState().status?.pendingRequests).toEqual([request]);
    expect(useLanStore.getState().status?.peers[0].registryReady).toBe(true);
    expect(useLanStore.getState().error).toBe('The previous request was declined');
  } finally { stop(); }
});

it('discards saved revisions and listener state when the native process restarts', async () => {
  storage.setItem('tessera-lan-public-state', JSON.stringify({ state: { status: { ...status([panel]), revision: 900, listening: true } }, version: 0 }));
  await useLanStore.persist.rehydrate();
  expect(useLanStore.getState().status?.revision).toBeUndefined();
  expect(useLanStore.getState().status?.listening).toBe(false);
  useLanStore.getState().setStatus({ ...status([]), revision: 1 });
  expect(useLanStore.getState().status?.revision).toBe(1);
});

it('still reads incoming requests if registering an event listener fails', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.mocked(listen).mockRejectedValueOnce(new Error('Listener registration failed'));
  vi.mocked(invoke).mockResolvedValue({ ...status([]), revision: 1, listenError: 'Port is occupied', listening: false });
  const stop = await initLanBridge();
  try {
    expect(useLanStore.getState().status?.listenError).toBe('Port is occupied');
    vi.mocked(invoke).mockResolvedValue({ ...status([]), revision: 2, listenError: null, listening: true });
    await vi.advanceTimersByTimeAsync(3000);
    expect(useLanStore.getState().status?.listening).toBe(true);
  } finally { stop(); warn.mockRestore(); }
});

it('reveals a successful connection from a wizard inside nested groups', async () => {
  const outer = useGroupStore.getState().createGroup(null, 'Local');
  useLayoutStore.getState().addPanel(outer, 'group');
  useGroupStore.getState().enterGroup(outer);
  useGroupStore.getState().commitEnterGroup();
  const inner = useGroupStore.getState().createGroup(outer, 'Nested');
  useLayoutStore.getState().addPanel(inner, 'group');
  useGroupStore.getState().enterGroup(inner);
  useGroupStore.getState().commitEnterGroup();
  const wizard = useLayoutStore.getState().addWidgetPanel('new-session');
  vi.mocked(invoke).mockResolvedValueOnce(identity()).mockResolvedValueOnce(status([panel]));
  const deviceId = await useLanStore.getState().requestPair('192.168.1.2');
  expect(deviceId).toBe('peer');
  useLayoutStore.getState().removePanel(wizard);
  revealRemoteGroup(deviceId!);
  expect(useGroupStore.getState().groupStack).toEqual([]);
  expect(useLayoutStore.getState()).toMatchObject({ focusedId: remoteGroup().id, activeTabId: remoteGroup().id });
  expect(useLayoutStore.getState().tabOrder).toEqual([outer, remoteGroup().id]);
  expect(useGroupStore.getState().groups.get(inner)?.childIds).toEqual([]);
});

it('restores a locally hidden computer and reveals it through maximized panels', async () => {
  useLanStore.getState().setStatus(status([panel]));
  syncRemoteGroups();
  closeRemoteGroup('peer');
  useLayoutStore.getState().addPanel('local', 'terminal');
  useLayoutStore.getState().toggleMaximized('local');
  vi.mocked(invoke).mockResolvedValueOnce(identity()).mockResolvedValueOnce(status([panel]));
  await useLanStore.getState().requestPair('192.168.1.2');
  revealRemoteGroup('peer');
  expect(useLanStore.getState().hiddenPeerIds).toEqual([]);
  expect(remoteGroup()).toBeDefined();
  expect(useLayoutStore.getState()).toMatchObject({ focusedId: remoteGroup().id, activeTabId: remoteGroup().id, maximizedId: remoteGroup().id });
});

it.each(['new', 'changed'] as const)('asks nobody before the person here agreed to a %s computer', async known => {
  const asked = () => vi.mocked(invoke).mock.calls.filter(([command]) => command === 'lan_request_pair').map(([, args]) => args);
  vi.mocked(invoke).mockResolvedValueOnce(identity(known));
  const cancelled = useLanStore.getState().requestPair('192.168.1.2');
  await vi.advanceTimersByTimeAsync(0);
  expect(useLanStore.getState().found).toMatchObject({ fingerprint: 'ABCD-1234', known });
  useLanStore.getState().answerFound(false);
  expect(await cancelled).toBeNull();
  expect(useLanStore.getState()).toMatchObject({ found: null, outgoing: null, error: null });
  expect(asked()).toEqual([]);

  vi.mocked(invoke).mockResolvedValueOnce(identity(known)).mockResolvedValueOnce(status([panel]));
  const agreed = useLanStore.getState().requestPair('192.168.1.2');
  await vi.advanceTimersByTimeAsync(0);
  useLanStore.getState().answerFound(true);
  expect(await agreed).toBe('peer');
  expect(asked()).toEqual([{ address: '192.168.1.2', deviceId: 'peer' }]);
});

it('synchronizes the connected group immediately when it is explicitly opened', () => {
  useLanStore.getState().setStatus(status([panel]));
  revealRemoteGroup('peer');
  expect(remoteGroup()).toBeDefined();
  expect(useLayoutStore.getState().focusedId).toBe(remoteGroup().id);
});

it('opening a hidden computer preserves panels that were closed individually', () => {
  useLanStore.getState().setStatus(status([panel]));
  syncRemoteGroups();
  closeRemotePanel('lan:peer:terminal-1');
  closeRemoteGroup('peer');
  revealRemoteGroup('peer');
  expect(remoteGroup()).toBeDefined();
  expect(remoteGroup().childIds).toEqual([]);
  expect(useLanStore.getState().hiddenPanelIds).toEqual(['lan:peer:terminal-1']);
});

it('keeps an unsuccessful connection open instead of accepting an offline saved peer', async () => {
  vi.mocked(invoke).mockResolvedValueOnce(identity()).mockResolvedValueOnce(status([], false));
  expect(await useLanStore.getState().requestPair('192.168.1.2')).toBeNull();
  expect(useLanStore.getState().error).toContain('not connected');
  expect(useLanStore.getState().outgoing).toBeNull();
});

it('reattaches an unchanged remote group after workspace restore overwrites the layout', () => {
  useLanStore.getState().setStatus(status([panel]));
  syncRemoteGroups();
  const id = remoteGroup().id;
  useLayoutStore.setState({ tabOrder: ['local'], panelTypes: { local: 'terminal' } });
  syncRemoteGroups();
  expect(useLayoutStore.getState().tabOrder).toEqual(['local', id]);
  expect(useLayoutStore.getState().panelTypes['lan:peer:terminal-1']).toBe('remote');
});

it('attaches newly discovered computers at root while the user is inside another group', () => {
  const local = useGroupStore.getState().createGroup(null);
  useLayoutStore.getState().addPanel(local, 'group');
  useGroupStore.getState().enterGroup(local);
  useGroupStore.getState().commitEnterGroup();
  useLanStore.getState().setStatus(status([panel]));
  syncRemoteGroups();
  expect(remoteGroup().parentId).toBeNull();
  expect(useLayoutStore.getState().tabOrder).toEqual([]);
  useGroupStore.getState().exitGroup();
  expect(useLayoutStore.getState().tabOrder).toContain(remoteGroup().id);
});

it('keeps offline/pending cached panels, but honors an authoritative empty roster', () => {
  useLanStore.getState().setStatus(status([panel]));
  useLanStore.getState().setStatus(status([], false));
  expect(useLanStore.getState().status?.peers[0].panels).toEqual([panel]);
  useLanStore.getState().setStatus(status([], true, false));
  expect(useLanStore.getState().status?.peers[0].panels).toEqual([panel]);
  useLanStore.getState().setStatus(status([], true, true));
  expect(useLanStore.getState().status?.peers[0].panels).toEqual([]);
});

it('updates an open group when panels are added or removed and clears stale panel types', () => {
  useLanStore.getState().setStatus(status([panel]));
  syncRemoteGroups();
  useGroupStore.getState().enterGroup(remoteGroup().id);
  useGroupStore.getState().commitEnterGroup();
  expect(useLayoutStore.getState().tabOrder).toEqual(['lan:peer:terminal-1']);
  useLanStore.getState().setStatus(status([{ ...panel, id: 'terminal-2' }]));
  syncRemoteGroups();
  expect(useLayoutStore.getState().tabOrder).toEqual(['lan:peer:terminal-2']);
  expect(useLayoutStore.getState().panelTypes['lan:peer:terminal-1']).toBeUndefined();
  useLanStore.getState().setStatus(status([]));
  syncRemoteGroups();
  expect(useLayoutStore.getState().tabOrder).toEqual([]);
});

it('closes only the local view, preserving the host roster and the remaining focus', () => {
  useLanStore.getState().setStatus(status([panel, { ...panel, id: 'chat', kind: 'chat' }]));
  syncRemoteGroups();
  useGroupStore.getState().enterGroup(remoteGroup().id);
  useGroupStore.getState().commitEnterGroup();
  useLayoutStore.setState({ maximizedId: 'lan:peer:terminal-1' });
  closeRemotePanel('lan:peer:terminal-1');
  expect(useLayoutStore.getState().tabOrder).toEqual(['lan:peer:chat']);
  expect(useLayoutStore.getState().focusedId).toBe('lan:peer:chat');
  expect(useLayoutStore.getState().maximizedId).toBeNull();
  expect(remoteGroup().childIds).toEqual(['lan:peer:chat']);
  expect(useLayoutStore.getState().panelTypes['lan:peer:terminal-1']).toBeUndefined();
  expect(useLanStore.getState().status?.peers[0].panels).toHaveLength(2);
  expect(invoke).not.toHaveBeenCalled();
});

it('keeps panels closed across refresh, reconnect and workspace restore, while discovering new panels', () => {
  useLanStore.getState().setStatus(status([panel]));
  syncRemoteGroups();
  closeRemotePanel('lan:peer:terminal-1');
  useLanStore.getState().setStatus(status([], false));
  syncRemoteGroups();
  expect(remoteGroup().childIds).toEqual([]);
  useLanStore.getState().setStatus(status([panel, { ...panel, id: 'new' }]));
  useGroupStore.getState().restoreGroups(new Map());
  useGroupStore.setState({ groups: new Map() });
  syncRemoteGroups();
  expect(remoteGroup().childIds).toEqual(['lan:peer:new']);
  useGroupStore.getState().enterGroup(remoteGroup().id);
  useGroupStore.getState().commitEnterGroup();
  restoreRemotePanels('peer');
  expect(useLayoutStore.getState().tabOrder).toEqual(['lan:peer:terminal-1', 'lan:peer:new']);
  expect(useLanStore.getState().hiddenPanelIds).toEqual([]);
  expect(invoke).not.toHaveBeenCalled();
});

it('persists local closes across application hydration and migrates old saved state', async () => {
  useLanStore.getState().setStatus(status([panel]));
  closeRemotePanel('lan:peer:terminal-1');
  const saved = storage.getItem('tessera-lan-public-state')!;
  expect(JSON.parse(saved).state.hiddenPanelIds).toEqual(['lan:peer:terminal-1']);
  useLanStore.setState({ status: null, hiddenPanelIds: [] });
  storage.setItem('tessera-lan-public-state', saved);
  await useLanStore.persist.rehydrate();
  syncRemoteGroups();
  expect(useLanStore.getState().hiddenPanelIds).toEqual(['lan:peer:terminal-1']);
  expect(remoteGroup().childIds).toEqual([]);
  expect(useLanStore.getState().status?.peers[0].connected).toBe(false);
  storage.setItem('tessera-lan-public-state', JSON.stringify({ state: { status: status([panel]) }, version: 0 }));
  await useLanStore.persist.rehydrate();
  expect(useLanStore.getState().hiddenPanelIds).toEqual([]);
});

it('scopes close/restore to one computer, including identical panel IDs and offline panels', () => {
  const incoming = status([panel], false);
  incoming.peers.push({ ...incoming.peers[0], deviceId: 'another-peer' });
  useLanStore.getState().setStatus(incoming);
  syncRemoteGroups();
  closeRemotePanel('lan:peer:terminal-1');
  const otherGroup = [...useGroupStore.getState().groups.values()].find(g => g.remotePeerId === 'another-peer')!;
  expect(otherGroup.childIds).toEqual(['lan:another-peer:terminal-1']);
  closeRemotePanel('lan:another-peer:terminal-1');
  restoreRemotePanels('peer');
  expect(remoteGroup().childIds).toEqual(['lan:peer:terminal-1']);
  expect(useLanStore.getState().hiddenPanelIds).toEqual(['lan:another-peer:terminal-1']);
  expect(invoke).not.toHaveBeenCalled();
});

it('can close the last visible panel and restore the empty open group', () => {
  useLanStore.getState().setStatus(status([panel]));
  syncRemoteGroups();
  useGroupStore.getState().enterGroup(remoteGroup().id);
  useGroupStore.getState().commitEnterGroup();
  closeRemotePanel('lan:peer:terminal-1');
  expect(useLayoutStore.getState().tabOrder).toEqual([]);
  expect(useLayoutStore.getState().activeTabId).toBeNull();
  expect(useLayoutStore.getState().focusedId).toBeNull();
  expect(useGroupStore.getState().getCurrentGroupId()).toBe(remoteGroup().id);
  restoreRemotePanels('peer');
  expect(useLayoutStore.getState().tabOrder).toEqual(['lan:peer:terminal-1']);
  expect(useLayoutStore.getState().activeTabId).toBe('lan:peer:terminal-1');
  expect(invoke).not.toHaveBeenCalled();
});

it('closes an open remote group locally and keeps it hidden through reconnects and new host panels', () => {
  useLanStore.getState().setStatus(status([panel]));
  syncRemoteGroups();
  const groupId = remoteGroup().id;
  useGroupStore.getState().enterGroup(groupId);
  useGroupStore.getState().commitEnterGroup();
  closeRemoteGroup('peer');
  expect(useGroupStore.getState().getCurrentGroupId()).toBeNull();
  expect(useGroupStore.getState().groups.has(groupId)).toBe(false);
  expect(useLayoutStore.getState().tabOrder).toEqual([]);
  expect(useLayoutStore.getState().panelTypes).toEqual({});
  useLanStore.getState().setStatus(status([], false));
  syncRemoteGroups();
  useLanStore.getState().setStatus(status([panel, { ...panel, id: 'new' }]));
  syncRemoteGroups();
  expect(remoteGroup()).toBeUndefined();
  expect(useLanStore.getState().status?.peers[0].panels).toHaveLength(2);
  restoreRemotePanels('peer');
  expect(remoteGroup().childIds).toEqual(['lan:peer:terminal-1', 'lan:peer:new']);
  expect(useLayoutStore.getState().tabOrder).toEqual([remoteGroup().id]);
  expect(invoke).not.toHaveBeenCalled();
});

it('removes a closed remote group from saved ancestor layouts without moving the current view', () => {
  useLanStore.getState().setStatus(status([panel]));
  syncRemoteGroups();
  const groupId = remoteGroup().id;
  const local = useGroupStore.getState().createGroup(null, 'Local');
  useLayoutStore.getState().addPanel(local, 'group');
  useGroupStore.getState().enterGroup(local);
  useGroupStore.getState().commitEnterGroup();
  closeRemoteGroup('peer');
  expect(useGroupStore.getState().getCurrentGroupId()).toBe(local);
  useGroupStore.getState().exitGroup();
  expect(useLayoutStore.getState().tabOrder).toEqual([local]);
  expect(useLayoutStore.getState().panelTypes[groupId]).toBeUndefined();
  expect(useLayoutStore.getState().panelTypes['lan:peer:terminal-1']).toBeUndefined();
});

it('persists group-level closes and removes a stale group restored by the workspace', async () => {
  useLanStore.getState().setStatus(status([panel]));
  syncRemoteGroups();
  const staleGroups = new Map(useGroupStore.getState().groups);
  closeRemoteGroup('peer');
  const saved = storage.getItem('tessera-lan-public-state')!;
  expect(JSON.parse(saved).state.hiddenPeerIds).toEqual(['peer']);
  useLanStore.setState({ hiddenPeerIds: [] });
  storage.setItem('tessera-lan-public-state', saved);
  await useLanStore.persist.rehydrate();
  useGroupStore.getState().restoreGroups(staleGroups);
  useLayoutStore.setState({ tabOrder: [...staleGroups.keys()] });
  syncRemoteGroups();
  expect(remoteGroup()).toBeUndefined();
  expect(useLayoutStore.getState().tabOrder).toEqual([]);
  expect(useLanStore.getState().hiddenPeerIds).toEqual(['peer']);
  expect(invoke).not.toHaveBeenCalled();
});

it('does not draw or store the same status again, but still orders later ones', () => {
  const changed = vi.fn();
  useLanStore.getState().setStatus({ ...status([panel]), revision: 5 });
  const stop = useLanStore.subscribe(changed);
  useLanStore.getState().setStatus({ ...status([panel]), revision: 9 });
  expect(changed).not.toHaveBeenCalled();
  useLanStore.getState().setStatus({ ...status([]), revision: 7 });
  expect(useLanStore.getState().status?.peers[0].panels).toHaveLength(1);
  useLanStore.getState().setStatus({ ...status([{ ...panel, busy: !panel.busy }]), revision: 10 });
  expect(changed).toHaveBeenCalledTimes(1);
  stop();
});

const rosterWith = (ids: string[], folders: SharedFolders, connected = true) => {
  const incoming = status(ids.map(id => ({ ...panel, id, name: id })), connected);
  incoming.peers[0].folders = folders;
  return incoming;
};
const show = (...args: Parameters<typeof rosterWith>) => { useLanStore.getState().setStatus(rosterWith(...args)); syncRemoteGroups(); };
const enter = (id: string) => { useGroupStore.getState().enterGroup(id); useGroupStore.getState().commitEnterGroup(); };
const at = (id: string) => useGroupStore.getState().groups.get(id);
const WORK = 'lan:peer:work', DEEP = 'lan:peer:deep';
const nested: SharedFolders = { order: ['work', 'a'], folders: [
  { id: 'deep', name: 'Deep', children: ['c'] }, { id: 'work', name: 'Work', color: '#ff0000', children: ['b', 'deep'] }] };
const all = ['a', 'b', 'c'];

it('shows the folders of the other computer, nested, with their names, colours and order', () => {
  show(all, nested);
  expect(remoteGroup().childIds).toEqual([WORK, 'lan:peer:a']);
  expect(at(WORK)).toMatchObject({ name: 'Work', color: '#ff0000', parentId: remoteGroup().id, childIds: ['lan:peer:b', DEEP], remotePeerId: 'peer' });
  expect(at(DEEP)).toMatchObject({ name: 'Deep', parentId: WORK, childIds: ['lan:peer:c'] });
  expect(useLayoutStore.getState().panelTypes).toMatchObject({ [WORK]: 'group', [DEEP]: 'group', 'lan:peer:c': 'remote' });
  expect(focusShortcutPanel('lan:peer:c')).toBe(true);
  expect(useGroupStore.getState().groupStack).toEqual([remoteGroup().id, WORK, DEEP]);
  expect(useGroupStore.getState().getBreadcrumb().map(level => level.name)).toEqual(expect.arrayContaining(['Other PC', 'Work', 'Deep']));
});

it('follows a rename, a colour, an order and a move there without leaving the open folder', () => {
  show(all, nested);
  enter(remoteGroup().id);
  enter(WORK);
  useLayoutStore.setState({ maximizedId: 'lan:peer:b' });
  show([...all, 'd'], { order: ['a', 'work'], folders: [{ id: 'work', name: 'Job', color: '#00ff00', children: ['d', 'b', 'c'] }] });
  expect(useGroupStore.getState().groupStack).toEqual([remoteGroup().id, WORK]);
  expect(useLayoutStore.getState().tabOrder).toEqual(['lan:peer:d', 'lan:peer:b', 'lan:peer:c']);
  expect([...useLayoutStore.getState().panelRects.keys()].sort()).toEqual(['lan:peer:b', 'lan:peer:c', 'lan:peer:d']);
  expect(useLayoutStore.getState().maximizedId).toBe('lan:peer:b');
  expect(at(WORK)).toMatchObject({ name: 'Job', color: '#00ff00' });
  expect(at(DEEP)).toBeUndefined();
  expect(useLayoutStore.getState().panelTypes[DEEP]).toBeUndefined();
  // The level behind it changed as well, and is shown right when going back.
  useGroupStore.getState().exitGroup();
  expect(useLayoutStore.getState().tabOrder).toEqual(['lan:peer:a', WORK]);
  expect(useLayoutStore.getState().panelRects.size).toBe(2);
});

it('leaves a folder that is removed or moved elsewhere on the other computer', () => {
  show(all, nested);
  for (const id of [remoteGroup().id, WORK, DEEP]) enter(id);
  show(all, { order: ['deep', 'work', 'a'], folders: [{ id: 'deep', name: 'Deep', children: ['c'] }, { id: 'work', name: 'Work', children: ['b'] }] });
  expect(useGroupStore.getState().groupStack).toEqual([remoteGroup().id, WORK]);
  expect(at(DEEP)).toMatchObject({ parentId: remoteGroup().id });
  show(all, { order: all, folders: [] });
  expect(useGroupStore.getState().groupStack).toEqual([remoteGroup().id]);
  expect(useLayoutStore.getState().tabOrder).toEqual(all.map(id => `lan:peer:${id}`));
});

it('closes a folder only here, with everything in it, until it is restored', async () => {
  show(all, nested);
  for (const id of [remoteGroup().id, WORK]) enter(id);
  await closePanel(WORK);
  syncRemoteGroups();
  expect(useGroupStore.getState().groupStack).toEqual([remoteGroup().id]);
  expect(useLayoutStore.getState().tabOrder).toEqual(['lan:peer:a']);
  expect([at(WORK), at(DEEP)]).toEqual([undefined, undefined]);
  // Also when the computer comes back with a new panel in that folder.
  show([...all, 'd'], { ...nested, folders: nested.folders.map(f => f.id === 'deep' ? { ...f, children: ['c', 'd'] } : f) });
  expect(remoteGroup().childIds).toEqual(['lan:peer:a']);
  restoreRemotePanels('peer');
  expect(useLayoutStore.getState().tabOrder).toEqual([WORK, 'lan:peer:a']);
  expect(at(DEEP)!.childIds).toEqual(['lan:peer:c', 'lan:peer:d']);
  expect(invoke).not.toHaveBeenCalled();
});

it('keeps the folders of a computer that is offline, and shows a flat list for an older version', () => {
  show(all, nested);
  useLanStore.getState().setStatus(status([], false));
  syncRemoteGroups();
  expect(at(DEEP)!.childIds).toEqual(['lan:peer:c']);
  useLanStore.getState().setStatus(status(all.map(id => ({ ...panel, id }))));
  syncRemoteGroups();
  expect(remoteGroup().childIds).toEqual(all.map(id => `lan:peer:${id}`));
  expect(at(WORK)).toBeUndefined();
});

it('moves a panel of this computer out of a remote folder instead of losing it', () => {
  show(all, nested);
  for (const id of [remoteGroup().id, WORK]) enter(id);
  useLayoutStore.getState().addPanel('mine');
  useGroupStore.getState().addToGroup(WORK, 'mine');
  syncRemoteGroups();
  expect(useGroupStore.getState().groupStack).toEqual([]);
  expect(useLayoutStore.getState().tabOrder).toEqual([remoteGroup().id, 'mine']);
  expect(useLayoutStore.getState().focusedId).toBe('mine');
  expect(at(WORK)!.childIds).toEqual(['lan:peer:b', DEEP]);
});

it('changes nothing when nothing changed, also inside a folder', () => {
  show(all, nested);
  for (const id of [remoteGroup().id, WORK]) enter(id);
  syncRemoteGroups();
  const changed = vi.fn();
  const stops = [useGroupStore.subscribe(changed), useLayoutStore.subscribe(changed)];
  show(all, structuredClone(nested));
  expect(changed).not.toHaveBeenCalled();
  stops.forEach(stop => stop());
});

it('does not take the focus or the large view when another computer appears', () => {
  useLayoutStore.getState().addPanel('mine');
  useLayoutStore.getState().toggleMaximized('mine');
  useLanStore.getState().setStatus(status([panel]));
  syncRemoteGroups();
  expect(useLayoutStore.getState().tabOrder).toContain(remoteGroup().id);
  expect(useLayoutStore.getState()).toMatchObject({ focusedId: 'mine', activeTabId: 'mine', maximizedId: 'mine' });
});
