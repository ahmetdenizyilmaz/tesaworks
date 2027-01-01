import { useCodexStore } from '../store/codexStore';
import { useOpenCodeStore } from '../store/opencodeStore';
import { useAntigravityStore } from '../store/antigravityStore';
import { codexConfig } from './codexBridge';
import type { CodexConfig } from '../types/codex';
/**
 * Panel bus — the frontend half of cross-panel messaging.
 *
 * Rust owns routing, delivery and turn detection (a webview's timers get
 * throttled to 1/s in an occluded window, so nothing that has to *wait* can
 * live here). This file does exactly two things:
 *
 *   1. Mirrors the panel list into Rust so `list_panels` can answer even when
 *      the window is minimised or a panel's React tree was never mounted.
 *   2. Paints injected messages into the target's transcript.
 *
 * Both subscriptions are installed once from `main.tsx`, at app root — NOT per
 * panel. Panels inside a collapsed group render as a preview and never mount
 * their ChatView, and those are exactly the panels that would otherwise go
 * missing from the roster.
 */
import { invoke } from '@tauri-apps/api/core';
import { useInstanceStore } from '../store/instanceStore';
import { useLayoutStore } from '../store/layoutStore';
import { captureGroupSnapshot, useGroupStore } from '../store/groupStore';
import { useChatStore } from '../store/chatStore';
import { conversationId } from './conversationId';
import { useWorkspaceWindowStore } from '../store/workspaceWindowStore';
import { folderTree, type SharedFolders } from './sharedFolders';

declare global {
  interface Window {
    __panelInject?: (instanceId: string, text: string) => void;
  }
}

interface PanelInfoPayload {
  provider?: 'claude' | 'codex' | 'opencode' | 'antigravity';
  codex_config?: CodexConfig;
  id: string;
  name: string;
  cwd: string;
  kind: 'chat' | 'terminal' | 'llm';
  status: string;
  busy: boolean;
  awaiting_user: boolean;
  model: string | null;
  session_id: string | null;
}

const SYNC_DEBOUNCE_MS = 250;
let syncTimer: ReturnType<typeof setTimeout> | null = null;
let lastSerialized = '';
let syncing = false;
let restored = false;

/** The saved panels are back. Before that the list is empty, which Rust would
 *  take for closed panels: after a reload it ended their screen control. */
export function panelsRestored() {
  restored = true;
  scheduleSync();
}

export function snapshot(): PanelInfoPayload[] {
  const chat = useChatStore.getState().sessions;
  const instances = useInstanceStore.getState().instances;
  const ls = useLayoutStore.getState();
  const { groups, rootLayout } = captureGroupSnapshot();

  // Every real panel, not just the current nav level. tabOrder holds only the
  // level being viewed (inside a group it's that group's children; at root the
  // grouped panels are absent), so union it with every group's childIds.
  // Filtering to this set also drops the orphan instances that accumulate in
  // instanceStore. Non-Claude panel types (computer/plugin/widget/group) are
  // excluded — they have no messageable session.
  const realIds = new Set<string>([...ls.tabOrder, ...(rootLayout?.tabOrder ?? [])]);
  for (const g of groups.values()) for (const c of g.childIds) realIds.add(c);

  const out: PanelInfoPayload[] = [];
  for (const id of realIds) {
    const inst = instances.get(id);
    if (!inst) continue; // group/widget/plugin id, or an orphan — skip
    const session = chat.get(inst.id);
    const kind: PanelInfoPayload['kind'] = inst.config.llmConfig
      ? 'llm'
      : inst.config.panelView === 'terminal'
        ? 'terminal'
        : 'chat';
    const codex = inst.config.agentProvider === 'codex' ? useCodexStore.getState().sessions[inst.id] : undefined;
    const opencode = inst.config.agentProvider === 'opencode' ? useOpenCodeStore.getState().sessions[inst.id] : undefined;
    const antigravity = inst.config.agentProvider === 'antigravity' ? useAntigravityStore.getState().sessions[inst.id] : undefined;
    out.push({
      provider: inst.config.agentProvider ?? 'claude',
      codex_config: inst.config.agentProvider === 'codex' ? codexConfig(inst.config) : undefined,
      id: inst.id,
      name: inst.name,
      cwd: inst.config.cwd,
      kind,
      status: inst.hibernation?.sleeping ? 'hibernated' : inst.status,
      busy: antigravity ? antigravity.busy : opencode ? opencode.status.type !== 'idle' : codex?.busy ?? session?.isStreaming ?? false,
      awaiting_user: opencode ? opencode.permissions.length + opencode.questions.length > 0 : (codex?.requests.length ?? session?.controlRequests?.length ?? 0) > 0,
      model: inst.config.model || null,
      session_id: conversationId(inst),
    });
  }
  return out;
}

/** How the panels are arranged here, for paired computers. */
export function folders(panels: PanelInfoPayload[]): SharedFolders {
  const { groups, rootLayout } = captureGroupSnapshot();
  return folderTree(new Set(panels.map(panel => panel.id)), groups, rootLayout?.tabOrder ?? useLayoutStore.getState().tabOrder,
    useWorkspaceWindowStore.getState().windows.map(window => window.groupId));
}

function scheduleSync(delay = SYNC_DEBOUNCE_MS) {
  // A trailing debounce can starve forever while any panel is streaming.
  if (syncTimer || syncing || !restored) return;
  syncTimer = setTimeout(async () => {
    syncTimer = null;
    const panels = snapshot();
    const roster = { panels, folders: folders(panels) };
    // Skip no-op pushes: chatStore fires on every streamed token.
    const serialized = JSON.stringify(roster);
    if (serialized === lastSerialized) return;
    syncing = true;
    let retryDelay = SYNC_DEBOUNCE_MS;
    try {
      await invoke('panel_registry_sync', roster);
      lastSerialized = serialized;
    } catch (err) {
      console.error('[panelBus] registry sync failed:', err);
      retryDelay = 1000;
    } finally {
      syncing = false;
      // Re-sample after acknowledgement: changes during IPC must not be lost.
      scheduleSync(retryDelay);
    }
  }, delay);
}

export function initPanelBus() {
  window.__panelInject = (instanceId: string, text: string) => {
    // Rust has already written this to the target's stdin; this makes the
    // person watching that panel see where the turn came from.
    const store = useChatStore.getState();
    if (store.sessions.has(instanceId)) {
      store.addUserMessage(instanceId, text);
      store.setStreaming(instanceId, true);
      return;
    }
    // No UI session yet (a panel that was never opened, e.g. in a collapsed
    // group). Don't just drop it: the streamed reply would later create a bare
    // session that then BLOCKS the file reseed, so the panel would open showing
    // an answer with no question and no prior history. Create the session,
    // seed the real history from disk, then append the injected turn.
    const inst = useInstanceStore.getState().instances.get(instanceId);
    if (!inst) return;
    store.initSession(instanceId);
    const sid = inst.claudeSessionId;
    const seedThenAdd = () => {
      useChatStore.getState().addUserMessage(instanceId, text);
      useChatStore.getState().setStreaming(instanceId, true);
    };
    if (sid && inst.config.cwd) {
      invoke<Array<{ role: string; content: string; timestamp?: string | null }>>(
        'session_load_history',
        { sessionId: sid, projectPath: inst.config.cwd },
      )
        .then((items) => {
          if (items && items.length) useChatStore.getState().seedHistory(instanceId, items);
        })
        .catch(() => {})
        .finally(seedThenAdd);
    } else {
      seedThenAdd();
    }
  };

  const unsubscribers = [
    useInstanceStore.subscribe(() => scheduleSync()),
    useLayoutStore.subscribe(() => scheduleSync()),
    useGroupStore.subscribe(() => scheduleSync()),
    useWorkspaceWindowStore.subscribe(() => scheduleSync()),
    useChatStore.subscribe(() => scheduleSync()),
    useCodexStore.subscribe(() => scheduleSync()),
    useOpenCodeStore.subscribe(() => scheduleSync()),
    useAntigravityStore.subscribe(() => scheduleSync()),
  ];
  return () => {
    restored = false;
    unsubscribers.forEach(unsubscribe => unsubscribe());
    if (syncTimer) clearTimeout(syncTimer);
    syncTimer = null;
    lastSerialized = '';
  };
}
