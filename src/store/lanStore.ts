import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { ensurePanelAtLevel, removePanelsFromWorkspace, useGroupStore } from './groupStore';
import { computeRects, getDefaultConfig, useLayoutStore } from './layoutStore';
import { focusShortcutPanel } from '../lib/panelShortcuts';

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
  /** Viewer-only preferences. Never sent to the owning computer. */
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
            ? { ...peer, panels: cached?.panels ?? [] } : peer;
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

/** Close this viewer's tile only: no session cleanup or network command. */
export function closeRemotePanel(id: string) {
  if (!splitRemotePanelId(id)) return;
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
  const open = groups.find(group => store.groupStack.includes(group.id));
  if (open) store.jumpToLevel(open.parentId);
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
  const group = [...useGroupStore.getState().groups.values()].find((g) => g.remotePeerId === deviceId);
  return group ? focusShortcutPanel(group.id) : false;
}

export function syncRemoteGroups() {
  const { status, hiddenPanelIds, hiddenPeerIds } = useLanStore.getState();
  if (!status) return;
  const groupStore = useGroupStore.getState();

  for (const peer of status.peers) {
    if (hiddenPeerIds.includes(peer.deviceId)) {
      removeRemoteGroup(peer.deviceId);
      continue;
    }
    let group = [...groupStore.groups.values()].find((g) => g.remotePeerId === peer.deviceId);
    if (!group) {
      const groupId = groupStore.createGroup(null, peer.name);
      useGroupStore.setState((state) => {
        const groups = new Map(state.groups);
        const created = groups.get(groupId);
        if (created) groups.set(groupId, { ...created, remotePeerId: peer.deviceId, color: '#51cf66' });
        return { groups };
      });
      group = useGroupStore.getState().groups.get(groupId);
    }
    if (!group) continue;
    // Restore can replace tabOrder after a peer's group was first created.
    // Repair its attachment even when the roster itself did not change.
    ensurePanelAtLevel(group.id, group.parentId, 'group');

    const childIds = peer.panels.map((panel) => remotePanelId(peer.deviceId, panel.id))
      .filter(id => !hiddenPanelIds.includes(id));
    const childrenChanged = group.childIds.join('\0') !== childIds.join('\0');
    const changed = group.name !== peer.name || childrenChanged;
    if (changed) {
      useGroupStore.setState((state) => {
        const groups = new Map(state.groups);
        const current = groups.get(group!.id);
        if (current) {
          groups.set(group!.id, {
            ...current,
            name: peer.name,
            childIds,
            layoutConfig: childrenChanged ? null : current.layoutConfig,
            panelRects: childrenChanged ? new Map() : current.panelRects,
            focusedChildId: childIds.includes(current.focusedChildId ?? '') ? current.focusedChildId : (childIds[0] ?? null),
            activeChildId: childIds.includes(current.activeChildId ?? '') ? current.activeChildId : (childIds[0] ?? null),
          });
        }
        return { groups };
      });
    }

    useLayoutStore.setState((state) => {
      const panelTypes = { ...state.panelTypes };
      let typesChanged = false;
      for (const id of Object.keys(panelTypes)) {
        if (splitRemotePanelId(id)?.deviceId === peer.deviceId && !childIds.includes(id)) {
          delete panelTypes[id];
          typesChanged = true;
        }
      }
      for (const id of childIds) if (panelTypes[id] !== 'remote') typesChanged = true;
      for (const id of childIds) panelTypes[id] = 'remote';
      return typesChanged ? { panelTypes } : state;
    });

    const openGroupId = useGroupStore.getState().getCurrentGroupId();
    if (openGroupId === group.id && useLayoutStore.getState().tabOrder.join('\0') !== childIds.join('\0')) {
      const currentLayout = useLayoutStore.getState();
      const focused = childIds.includes(currentLayout.focusedId ?? '') ? currentLayout.focusedId : (childIds[0] ?? null);
      const config = childIds.length ? getDefaultConfig(childIds, focused) : null;
      const rects = config ? computeRects(config, focused, currentLayout.stealFraction, currentLayout.sidebarSlotFractions) : new Map();
      currentLayout.restoreLayout(
        childIds, childIds.includes(currentLayout.activeTabId ?? '') ? currentLayout.activeTabId : focused,
        focused, config, rects, currentLayout.stealFraction,
        currentLayout.panelTypes, currentLayout.widgetKinds, currentLayout.sidebarSlotFractions,
      );
    }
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

