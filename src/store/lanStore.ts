import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { captureGroupSnapshot, ensurePanelAtLevel, removePanelsFromWorkspace, updateLevelLayout, useGroupStore, type GroupState } from './groupStore';
import { inBackground, computeRects, getDefaultConfig, useLayoutStore, type PanelType } from './layoutStore';
import { focusShortcutPanel } from '../lib/panelShortcuts';
import { visibleFolders, type SharedFolders } from '../lib/sharedFolders';

export interface RemotePanelInfo {
  id: string;
  name: string;
  cwd: string;
  kind: string;
  provider: string;
  status: string;
  busy: boolean;
  awaitingUser: boolean;
  model: string | null;
  reachable: boolean;
  terminalInput?: boolean;
  terminalStream?: boolean;
}

export interface LanPeerState {
  deviceId: string;
  name: string;
  address: string;
  connected: boolean;
  panels: RemotePanelInfo[];
  /** Missing when that computer's version does not send its folders. */
  folders?: SharedFolders | null;
  /** False until the first authoritative roster arrives on this connection. */
  registryReady?: boolean;
}

/** A computer that asked to connect and is waiting for Approve / Decline. */
export interface LanPairRequest {
  requestId: string;
  deviceId: string;
  name: string;
  address: string;
  fingerprint: string;
  receivedAt: number;
}

export interface LanStatus {
  /** Native snapshot order, shared by command replies and events. */
  revision?: number;
  sharing: boolean;
  listening?: boolean;
  listenError?: string | null;
  deviceId: string;
  name: string;
  /** Short digest of this computer's key, shown on both sides during a request. */
  fingerprint: string;
  port: number;
  addresses: string[];
  peers: LanPeerState[];
  pendingRequests: LanPairRequest[];
}

/** The computer that answered at an address. */
export interface LanIdentity {
  deviceId: string;
  name: string;
  address: string;
  fingerprint: string;
  known: 'new' | 'paired' | 'changed';
}

interface LanStoreState {
  status: LanStatus | null;
  error: string | null;
  /** Waits for the person here to agree that this is the right computer. */
  found: LanIdentity | null;
  /** Address of an outgoing connection request still waiting for approval. */
  outgoing: string | null;
  /** Viewer-only preferences: panels and folders closed here. Never sent to the owning computer. */
  hiddenPanelIds: string[];
  hiddenPeerIds: string[];
  setStatus: (status: LanStatus) => void;
  setError: (error: string | null) => void;
  /**
   * Ask the computer at `address` to connect, after showing who answered
   * there (`found`). Resolves to the paired device id once its user approves,
   * or null, with `error` set unless it was cancelled here.
   */
  requestPair: (address: string) => Promise<string | null>;
  answerFound: (agreed: boolean) => void;
  respondPairRequest: (requestId: string, accept: boolean) => Promise<void>;
}

/** The id of a panel or folder of another computer. */
export const remotePanelId = (deviceId: string, panelId: string) => `lan:${deviceId}:${panelId}`;

export function splitRemotePanelId(id: string): { deviceId: string; panelId: string } | null {
  if (!id.startsWith('lan:')) return null;
  const second = id.indexOf(':', 4);
  if (second < 0) return null;
  return { deviceId: id.slice(4, second), panelId: id.slice(second + 1) };
}

const sameStatus = (a: LanStatus, b: LanStatus) =>
  JSON.stringify({ ...a, revision: 0 }) === JSON.stringify({ ...b, revision: 0 });

let decideFound: (agreed: boolean) => void = () => {};

export const useLanStore = create<LanStoreState>()(
  persist(
    (set, get) => ({
      status: null,
      error: null,
      outgoing: null,
      found: null,
      hiddenPanelIds: [],
      hiddenPeerIds: [],
      setStatus: (incoming) => {
        // A connect/approve command may resolve after a newer registry or
        // approval event. Never let that reply roll capabilities/prompts back.
        const revision = get().status?.revision;
        if (revision !== undefined && incoming.revision !== undefined && incoming.revision < revision) return;
        // The backend deliberately does not persist transcripts or panel
        // rosters. Retain the last public roster in localStorage so an offline
        // computer still has a useful, clearly marked subgroup.
        const previous = get().status?.peers ?? [];
        const peers = incoming.peers.map((peer) => {
          const cached = previous.find((p) => p.deviceId === peer.deviceId);
          const awaitingRoster = peer.registryReady === false;
          return peer.panels.length === 0 && (!peer.connected || awaitingRoster)
            ? { ...peer, panels: cached?.panels ?? [], folders: cached?.folders } : peer;
        });
        const status = { ...incoming, peers };
        // The same answer again must not draw every tab and write it to disk.
        const current = get().status;
        if (current && sameStatus(current, status)) current.revision = status.revision;
        else set({ status });
        scheduleWorkspaceSync();
      },
      setError: (error) => set({ error }),
      requestPair: async (address) => {
        const trimmed = address.trim();
        if (!trimmed || get().outgoing) return null;
        set({ outgoing: trimmed, error: null });
        try {
          const found = await invoke<LanIdentity>('lan_identify', { address: trimmed });
          if (found.known !== 'paired') {
            set({ found });
            const agreed = await new Promise<boolean>((resolve) => { decideFound = resolve; });
            set({ found: null });
            if (!agreed) return null;
          }
          const status = await invoke<LanStatus>('lan_request_pair', { address: trimmed, deviceId: found.deviceId });
          get().setStatus(status);
          // Build the subgroup now so the caller can reveal it immediately.
          flushWorkspaceSync();
          const peer = get().status?.peers.find((p) => p.deviceId === found.deviceId && p.connected);
          if (!peer) {
            set({ error: 'The computer is not connected. Check that TesaWorks is open there, then try again.' });
            return null;
          }
          return peer.deviceId;
        } catch (err) {
          set({ error: String(err) });
          return null;
        } finally {
          set({ outgoing: null });
        }
      },
      answerFound: (agreed) => decideFound(agreed),
      respondPairRequest: async (requestId, accept) => {
        set({ error: null });
        try {
          get().setStatus(await invoke<LanStatus>('lan_respond_pair_request', { requestId, accept }));
        } catch (err) {
          set({ error: String(err) });
        }
      },
    }),
    {
      name: 'tessera-lan-public-state',
      // Requests and in-flight state are meaningless after a restart.
      partialize: (state) => ({
        status: state.status ? { ...state.status, revision: undefined, listening: false, listenError: null, pendingRequests: [] } : null,
        hiddenPanelIds: state.hiddenPanelIds,
        hiddenPeerIds: state.hiddenPeerIds,
      }),
      merge: (persisted, current) => {
        const stored = persisted as Partial<LanStoreState> | undefined;
        const saved = stored?.status ?? null;
        return {
          ...current,
          hiddenPanelIds: Array.isArray(stored?.hiddenPanelIds)
            ? stored.hiddenPanelIds.filter((id): id is string => typeof id === 'string' && !!splitRemotePanelId(id)) : [],
          hiddenPeerIds: Array.isArray(stored?.hiddenPeerIds)
            ? stored.hiddenPeerIds.filter((id): id is string => typeof id === 'string' && !!id) : [],
          status: saved ? { ...saved, revision: undefined, listening: false, listenError: null, fingerprint: saved.fingerprint ?? '', pendingRequests: [],
            peers: saved.peers.map(peer => ({ ...peer, connected: false, registryReady: false })),
          } : null,
          error: null,
          outgoing: null,
        };
      },
    },
  ),
);

let syncTimer: ReturnType<typeof setTimeout> | null = null;
function scheduleWorkspaceSync(delay = 50) {
  if (syncTimer) return;
  syncTimer = setTimeout(() => {
    syncTimer = null;
    syncRemoteGroups();
  }, delay);
}

function flushWorkspaceSync() {
  if (syncTimer) clearTimeout(syncTimer);
  syncTimer = null;
  syncRemoteGroups();
}

/** The group that stands for a whole computer, not for a folder in it. */
const isComputer = (group: GroupState, deviceId: string) => group.remotePeerId === deviceId && !splitRemotePanelId(group.id);
const computerGroup = (deviceId: string) => [...useGroupStore.getState().groups.values()].find(group => isComputer(group, deviceId));

/** Close this viewer's tile or folder only: no session cleanup or network command. */
export function closeRemotePanel(id: string) {
  if (!splitRemotePanelId(id)) return;
  const store = useGroupStore.getState();
  if (store.groupStack.includes(id)) store.jumpToLevel(store.groups.get(id)?.parentId ?? null);
  useLanStore.setState((state) => state.hiddenPanelIds.includes(id) ? state
    : { hiddenPanelIds: [...state.hiddenPanelIds, id] });
  removePanelsFromWorkspace([id]);
  flushWorkspaceSync();
}

export function restoreRemotePanels(deviceId: string) {
  useLanStore.setState((state) => ({
    hiddenPanelIds: state.hiddenPanelIds.filter(id => splitRemotePanelId(id)?.deviceId !== deviceId),
    hiddenPeerIds: state.hiddenPeerIds.filter(id => id !== deviceId),
  }));
  flushWorkspaceSync();
}

/** Hide an entire computer locally, while keeping its pairing and agents alive. */
export function closeRemoteGroup(deviceId: string) {
  useLanStore.setState(state => state.hiddenPeerIds.includes(deviceId) ? state
    : { hiddenPeerIds: [...state.hiddenPeerIds, deviceId] });
  removeRemoteGroup(deviceId);
}

function removeRemoteGroup(deviceId: string) {
  const store = useGroupStore.getState();
  const groups = [...store.groups.values()].filter(group => group.remotePeerId === deviceId);
  const open = groups.find(group => isComputer(group, deviceId));
  if (open && store.groupStack.includes(open.id)) store.jumpToLevel(open.parentId);
  const ids = new Set(groups.flatMap(group => [group.id, ...group.childIds]));
  for (const id of Object.keys(useLayoutStore.getState().panelTypes)) {
    if (splitRemotePanelId(id)?.deviceId === deviceId) ids.add(id);
  }
  if (ids.size) removePanelsFromWorkspace(ids);
}

/** Explicitly opening a computer restores its group and navigates to its level. */
export function revealRemoteGroup(deviceId: string) {
  if (!useLanStore.getState().status?.peers.some(peer => peer.deviceId === deviceId)) return false;
  useLanStore.setState(state => state.hiddenPeerIds.includes(deviceId)
    ? { hiddenPeerIds: state.hiddenPeerIds.filter(id => id !== deviceId) } : state);
  // A successful reconnect may still have a debounced roster update pending.
  // Rebuild before navigating, while preserving individually closed panels.
  flushWorkspaceSync();
  const group = computerGroup(deviceId);
  return group ? focusShortcutPanel(group.id) : false;
}

/** What to show of a computer: each group by its id here. */
function wantedGroups(peer: LanPeerState, computer: GroupState, hidden: Set<string>) {
  const here = (id: string) => remotePanelId(peer.deviceId, id);
  const { root, folders } = visibleFolders(peer.panels.map(panel => panel.id), peer.folders, id => hidden.has(here(id)));
  const wanted = new Map<string, Pick<GroupState, 'name' | 'color' | 'parentId' | 'childIds'>>([
    [computer.id, { name: peer.name, color: computer.color, parentId: computer.parentId, childIds: root.map(here) }],
  ]);
  for (const [id, folder] of folders) wanted.set(here(id), { name: folder.name, color: folder.color,
    parentId: folder.parent === null ? computer.id : here(folder.parent), childIds: folder.children.map(here) });
  return wanted;
}

/** Another computer's groups cannot hold panels of this one. Whatever was
 * opened there moves next to that computer, and the person goes along. */
function bringHome(deviceId: string, computer: GroupState) {
  const strays = [...captureGroupSnapshot().groups.values()].filter(group => group.remotePeerId === deviceId)
    .flatMap(group => group.childIds).filter(id => splitRemotePanelId(id)?.deviceId !== deviceId);
  for (const id of strays) useGroupStore.getState().movePanelToLevel(id, computer.parentId);
  const last = strays.at(-1);
  if (last) focusShortcutPanel(last);
}

const same = (a: string[], b: string[]) => a.length === b.length && a.every((id, i) => id === b[i]);

/** Make one level of a computer show exactly `childIds`, also while it is open. */
function syncLevel(groupId: string, childIds: string[]) {
  const shown = captureGroupSnapshot().groups.get(groupId);
  if (!shown || same(shown.childIds, childIds)) return;
  const first = childIds[0] ?? null;
  const focusedId = childIds.includes(shown.focusedChildId ?? '') ? shown.focusedChildId : first;
  const activeTabId = childIds.includes(shown.activeChildId ?? '') ? shown.activeChildId : first;
  // Panels that stay keep their place and the dividers keep their size.
  const config = shown.layoutConfig && { ...shown.layoutConfig, slotRects: undefined,
    panelOrder: shown.layoutConfig.panelOrder.filter(id => childIds.includes(id)) };
  const layoutConfig = childIds.length ? getDefaultConfig(childIds, focusedId, config) : null;
  const layout = useLayoutStore.getState();
  if (useGroupStore.getState().getCurrentGroupId() !== groupId) {
    updateLevelLayout(groupId, { tabOrder: childIds, activeTabId, focusedId, layoutConfig, panelRects: new Map() });
    return;
  }
  const { maximizedId } = layout;
  layout.restoreLayout(childIds, activeTabId, focusedId, layoutConfig,
    layoutConfig ? computeRects(layoutConfig, focusedId, layout.stealFraction, layout.sidebarSlotFractions) : new Map(),
    layout.stealFraction, layout.panelTypes, layout.widgetKinds, layout.sidebarSlotFractions);
  // A new panel over there must not end the large view of this one.
  if (maximizedId && childIds.includes(maximizedId)) useLayoutStore.setState({ maximizedId });
  useGroupStore.setState({ groups: captureGroupSnapshot().groups });
}

function syncComputer(peer: LanPeerState, computer: GroupState, hidden: Set<string>) {
  bringHome(peer.deviceId, computer);
  const wanted = wantedGroups(peer, computer, hidden);

  // Leave a folder that is gone, or that now stands somewhere else.
  const stack = useGroupStore.getState().groupStack;
  const lost = stack.findIndex((id, i) => useGroupStore.getState().groups.get(id)?.remotePeerId === peer.deviceId
    && (!wanted.has(id) || wanted.get(id)!.parentId !== (stack[i - 1] ?? null)));
  if (lost >= 0) useGroupStore.getState().jumpToLevel(stack[lost - 1] ?? null);

  // The kind of a panel first: a level must never show one it does not know.
  const types = new Map<string, PanelType>();
  for (const { childIds } of wanted.values()) for (const id of childIds) types.set(id, wanted.has(id) ? 'group' : 'remote');
  useLayoutStore.setState(state => {
    const ours = Object.keys(state.panelTypes).filter(id => splitRemotePanelId(id)?.deviceId === peer.deviceId);
    if (ours.length === types.size && ours.every(id => state.panelTypes[id] === types.get(id))) return state;
    const panelTypes = { ...state.panelTypes };
    for (const id of ours) delete panelTypes[id];
    return { panelTypes: { ...panelTypes, ...Object.fromEntries(types) } };
  });

  useGroupStore.setState(state => {
    const groups = new Map(state.groups);
    let changed = false;
    for (const [id, group] of state.groups) {
      if (group.remotePeerId === peer.deviceId && !wanted.has(id)) changed = groups.delete(id) || changed;
    }
    for (const [id, { name, color, parentId }] of wanted) {
      const group = groups.get(id);
      if (group && group.name === name && group.color === color && group.parentId === parentId) continue;
      changed = true;
      groups.set(id, { childIds: [], layoutConfig: null, panelRects: new Map(), focusedChildId: null, activeChildId: null,
        stealFraction: { x: 0.5, y: 0.5 }, ...group, id, name, color, parentId, remotePeerId: peer.deviceId });
    }
    return changed ? { groups } : state;
  });
  for (const [id, { childIds }] of wanted) syncLevel(id, childIds);
}

export function syncRemoteGroups() {
  const { status, hiddenPanelIds, hiddenPeerIds } = useLanStore.getState();
  if (!status) return;
  const hidden = new Set(hiddenPanelIds);

  for (const peer of status.peers) {
    if (hiddenPeerIds.includes(peer.deviceId)) {
      removeRemoteGroup(peer.deviceId);
      continue;
    }
    let group = computerGroup(peer.deviceId);
    if (!group) {
      const groupId = useGroupStore.getState().createGroup(null, peer.name);
      group = { ...useGroupStore.getState().groups.get(groupId)!, remotePeerId: peer.deviceId, color: '#51cf66' };
      useGroupStore.setState((state) => ({ groups: new Map(state.groups).set(groupId, group!) }));
    }
    // Restore can replace tabOrder after a peer's group was first created.
    // Repair its attachment even when the roster itself did not change.
    // It comes in the background, so it must not take the focus or the large view.
    inBackground(() => ensurePanelAtLevel(group.id, group.parentId, 'group'));
    syncComputer(peer, group, hidden);
  }
}

export function forgetRemoteGroup(deviceId: string) {
  useLanStore.setState((state) => ({
    hiddenPanelIds: state.hiddenPanelIds.filter(id => splitRemotePanelId(id)?.deviceId !== deviceId),
    hiddenPeerIds: state.hiddenPeerIds.filter(id => id !== deviceId),
  }));
  removeRemoteGroup(deviceId);
}

const LAN_CHECK_MS = 60_000;
export async function initLanBridge() {
  const unsubscribers = [
    useLayoutStore.subscribe(() => scheduleWorkspaceSync()),
    useGroupStore.subscribe(() => scheduleWorkspaceSync()),
  ];
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  // Events give immediate updates; asking now and then, and when someone comes
  // back to the window, recovers a lost one. Without events it is the only way.
  let every = LAN_CHECK_MS;
  let asking = false; // requests never stack
  const refresh = async () => {
    if (asking || stopped) return;
    asking = true;
    clearTimeout(timer);
    try {
      const status = await invoke<LanStatus>('lan_status');
      if (!stopped) useLanStore.getState().setStatus(status);
    } catch (error) {
      if (!stopped) useLanStore.getState().setError(String(error));
    } finally {
      asking = false;
      if (!stopped) timer = setTimeout(() => void refresh(), every);
    }
  };
  const listeners = await Promise.allSettled([
    listen<LanStatus>('lan-state', event => useLanStore.getState().setStatus(event.payload)),
    listen<string>('lan-error', event => useLanStore.getState().setError(event.payload)),
    listen<string>('lan-peer-forgotten', event => forgetRemoteGroup(event.payload)),
    refresh(),
  ]);
  for (const result of listeners) {
    if (result.status === 'fulfilled' && result.value) unsubscribers.push(result.value);
    else if (result.status === 'rejected') {
      console.warn('[lan] Event listener unavailable; using status refresh.', result.reason);
      every = 3000;
    }
  }
  if (every !== LAN_CHECK_MS && !stopped) { clearTimeout(timer); timer = setTimeout(() => void refresh(), every); }
  const back = () => void refresh();
  globalThis.window?.addEventListener?.('focus', back);
  unsubscribers.push(() => globalThis.window?.removeEventListener?.('focus', back));
  return () => { stopped = true; clearTimeout(timer); unsubscribers.forEach(stop => stop()); };
}

export function remotePanelByCompositeId(id: string): { peer: LanPeerState; panel: RemotePanelInfo } | null {
  const parsed = splitRemotePanelId(id);
  if (!parsed) return null;
  const peer = useLanStore.getState().status?.peers.find((p) => p.deviceId === parsed.deviceId);
  const panel = peer?.panels.find((p) => p.id === parsed.panelId);
  return peer && panel ? { peer, panel } : null;
}

