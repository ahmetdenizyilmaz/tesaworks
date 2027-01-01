import { validateWorkspace } from './validateWorkspace';
import { isLivePanel, keptWorkspace } from './rejoin';
import { useSettingsStore } from '../store/settingsStore';
import { reportStorageError } from '../store/storageStatus';
import { invoke } from '@tauri-apps/api/core';
import { useInstanceStore } from '../store/instanceStore';
import { useLayoutStore, getDefaultConfig, computeRects, type PanelType } from '../store/layoutStore';
import { useGroupStore, captureGroupSnapshot, ensurePanelAtLevel, type GroupState } from '../store/groupStore';
import { usePluginStore } from '../store/pluginStore';
import { useWorkspaceWindowStore, type DetachedWorkspace } from '../store/workspaceWindowStore';
import { useLlmChatStore } from '../store/llmChatStore';
import { useCodexStore } from '../store/codexStore';
import { useOfficeGameStore } from '../store/officeGameStore';
import { stopOpenCodeWatch } from './opencodeBridge';
import { stopAntigravityWatch } from './antigravityBridge';
import { normalizePanelShortcuts, usePanelShortcutStore, type PanelShortcutBindings } from '../store/panelShortcutStore';
import { INSTANCE_COLORS, type ClaudeInstance, type InstanceConfig } from '../types/instance';
import type { LayoutConfig, PanelRect, SavedWorkspace, StealFraction } from '../types/session';
import { useWorkspaceHistoryStore } from '../store/workspaceHistoryStore';
import { useRecentPanelStore } from '../store/recentPanelStore';
import type { PluginManifest } from '../types/plugin';
import { useAppearanceStore } from '../store/appearanceStore';
import type { PanelBackground } from './panelBackground';
import { usePanelLockStore } from '../store/panelLockStore';
import { normalizeHibernation, type PanelHibernation } from './panelHibernationPolicy';
import { idleTimeToSave } from './panelActivityClock';

// ─── Keys ────────────────────────────────────────────────────────────────────

// Same key the legacy v2 auto-save used so existing users' workspaces survive
export const AUTOSAVE_KEY = 'tessera-autosave';
// Legacy key groupStore used to persist itself; read once for v2 migration
const LEGACY_GROUPS_KEY = 'tessera-groups';

const SAVE_DEBOUNCE_MS = 300;

// ─── Snapshot Types ──────────────────────────────────────────────────────────

export interface SavedInstance {
  id: string;
  name: string;
  color: string;
  config: InstanceConfig;
  hibernation?: PanelHibernation;
  llmConversationId?: string;
  claudeSessionId?: string;
  codexThreadId?: string;
  codexHasTurns?: boolean;
  opencodeSessionId?: string;
  opencodeDataId?: string;
  antigravityConversationId?: string;
  antigravityDataId?: string;
}

export interface SerializedGroup {
  id: string;
  name: string;
  icon?: string;
  color?: string;
  parentId: string | null;
  childIds: string[];
  layoutConfig: LayoutConfig | null;
  panelRects: Record<string, PanelRect>;
  focusedChildId: string | null;
  activeChildId: string | null;
  stealFraction: StealFraction;
  sidebarSlotFractions?: number[];
  remotePeerId?: string;
}

export interface SavedLayout {
  tabOrder: string[];
  activeTabId: string | null;
  focusedId: string | null;
  layoutConfig: LayoutConfig | null;
  panelRects: Record<string, PanelRect>;
  stealFraction: StealFraction;
  panelTypes: Record<string, PanelType>;
  widgetKinds: Record<string, string>;
  /** Per-slot heights for the 5+ layout's sidebar stack. Optional — older
   *  snapshots simply restore with equal slots. */
  sidebarSlotFractions?: number[];
}

export interface SavedPlugin {
  id: string;
  pluginName: string;
  title?: string;
  browserUrl?: string;
  kept?: boolean;
  renamed?: boolean;
  webApp?: PluginManifest;
}

export interface WorkspaceSnapshotV3 {
  version: 3;
  savedAt: number;
  instances: SavedInstance[];
  layout: SavedLayout;
  groups: Record<string, SerializedGroup>;
  plugins: SavedPlugin[];
  panelShortcuts?: PanelShortcutBindings;
  lockedPanelIds?: string[];
  panelBackgrounds?: Record<string, PanelBackground>;
  windows?: DetachedWorkspace[];
}

/** Internal: legacy v2 snapshots may lack a layout section entirely */
interface NormalizedSnapshot {
  instances: SavedInstance[];
  layout: SavedLayout | null;
  groups: Record<string, SerializedGroup>;
  plugins: SavedPlugin[];
  panelShortcuts?: PanelShortcutBindings;
  lockedPanelIds?: string[];
  panelBackgrounds?: Record<string, PanelBackground>;
  windows?: DetachedWorkspace[];
}

// ─── Serialize ───────────────────────────────────────────────────────────────

/** `exactIdle`: with each panel's idle time of this moment, not of a few minutes ago. */
export function serializeWorkspace(exactIdle = true): WorkspaceSnapshotV3 {
  const instances = useInstanceStore.getState().instances;
  const pluginInstances = usePluginStore.getState().instances;
  const ls = useLayoutStore.getState();

  // When inside a group, layoutStore holds that group's children — the real
  // root layout sits at the bottom of the group navigation stack, and the
  // live layout is synced back into the currently open group.
  const { groups, rootLayout } = captureGroupSnapshot();

  const layoutSrc = rootLayout ?? {
    tabOrder: ls.tabOrder,
    activeTabId: ls.activeTabId,
    focusedId: ls.focusedId,
    layoutConfig: ls.layoutConfig,
    panelRects: ls.panelRects,
    stealFraction: ls.stealFraction,
  };

  const serializedGroups: Record<string, SerializedGroup> = {};
  for (const [id, group] of groups) {
    serializedGroups[id] = {
      ...group,
      panelRects: Object.fromEntries(group.panelRects),
    };
  }

  const openPanels = new Set([...layoutSrc.tabOrder, ...[...groups.values()].flatMap(group => group.childIds)]);

  return {
    version: 3,
    windows: useWorkspaceWindowStore.getState().windows,
    savedAt: Date.now(),
    panelShortcuts: Object.fromEntries(Object.entries(usePanelShortcutStore.getState().bindings).filter(([, id]) => openPanels.has(id))),
    panelBackgrounds: Object.fromEntries(Object.entries(useAppearanceStore.getState().panels).filter(([id]) => openPanels.has(id))),
    lockedPanelIds: [...usePanelLockStore.getState().lockedIds].filter(id => openPanels.has(id)),
    instances: Array.from(instances.values()).map((inst) => ({
      id: inst.id,
      name: inst.name,
      color: inst.color,
      config: inst.config,
      hibernation: { ...normalizeHibernation(inst.hibernation), idleMs: idleTimeToSave(inst.id, exactIdle) },
      llmConversationId: inst.config.llmConfig ? (useLlmChatStore.getState().identities[inst.id] ?? inst.id) : undefined,
      claudeSessionId: inst.claudeSessionId,
      // Older empty chats have no rollout. Named empty terminals do: retain
      // their exact identity without inventing a first message.
      codexThreadId: inst.codexHasTurns === false && !inst.codexResumable ? undefined : inst.codexThreadId,
      codexHasTurns: inst.codexHasTurns,
      opencodeSessionId: inst.opencodeSessionId,
      opencodeDataId: inst.opencodeDataId,
      antigravityConversationId: inst.antigravityConversationId,
      antigravityDataId: inst.antigravityDataId,
    })),
    layout: {
      tabOrder: [...layoutSrc.tabOrder],
      activeTabId: layoutSrc.activeTabId,
      focusedId: layoutSrc.focusedId,
      layoutConfig: layoutSrc.layoutConfig,
      panelRects: Object.fromEntries(layoutSrc.panelRects),
      stealFraction: layoutSrc.stealFraction,
      // panelTypes / widgetKinds are global (they also cover panels hidden
      // inside groups), so always take the live values
      panelTypes: { ...ls.panelTypes },
      widgetKinds: { ...ls.widgetKinds },
      // Sidebar slot sizes are a user preference shared across layouts
      sidebarSlotFractions: [...ls.sidebarSlotFractions],
    },
    groups: serializedGroups,
    plugins: Array.from(pluginInstances.values()).map((p) => ({
      webApp:usePluginStore.getState().registry.get(p.pluginName)?.customWebApp?usePluginStore.getState().registry.get(p.pluginName):undefined,
      browserUrl: p.browserUrl,
      kept: p.kept || undefined,
      renamed: p.renamed || undefined,
      id: p.id,
      pluginName: p.pluginName,
      title: p.title,
    })),
  };
}

// ─── Migration ───────────────────────────────────────────────────────────────

/**
 * stealFraction used to be a single scalar applied to both axes; it is now
 * per-axis. Old snapshots (autosave, .ady files, group snapshots) may still
 * carry a number — expand it to both axes.
 */
export function normalizeStealFraction(
  v: StealFraction | number | null | undefined,
): StealFraction {
  if (typeof v === 'number') return { x: v, y: v };
  return v ?? { x: 0.5, y: 0.5 };
}

function readLegacyGroups(): Record<string, SerializedGroup> {
  try {
    const raw = localStorage.getItem(LEGACY_GROUPS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as { groups?: Record<string, SerializedGroup> };
    return parsed.groups ?? {};
  } catch {
    return {};
  }
}

/**
 * Migrate the legacy v2 `SavedWorkspace` shape:
 * - groups were persisted separately under 'tessera-groups'
 * - plugin instances were never persisted; recover the plugin name from the
 *   stable panel id ('plugin-<name>-<timestamp>') so panels aren't ghosts
 */
function migrateV2(saved: SavedWorkspace): NormalizedSnapshot | null {
  if (!saved.instances?.length) return null;

  const layout: SavedLayout | null = saved.layout
    ? {
        tabOrder: saved.layout.tabOrder ?? [],
        activeTabId: saved.layout.activeTabId ?? null,
        focusedId: saved.layout.focusedId ?? null,
        layoutConfig: saved.layout.layoutConfig ?? null,
        panelRects: saved.layout.panelRects ?? {},
        stealFraction: normalizeStealFraction(saved.layout.stealFraction),
        panelTypes: saved.layout.panelTypes ?? {},
        widgetKinds: saved.layout.widgetKinds ?? {},
      }
    : null;

  const plugins: SavedPlugin[] = [];
  if (layout) {
    for (const [id, type] of Object.entries(layout.panelTypes)) {
      if (type !== 'plugin') continue;
      const match = /^plugin-(.+)-\d+$/.exec(id);
      if (match) plugins.push({ id, pluginName: match[1] });
    }
  }

  return {
    instances: saved.instances,
    layout,
    groups: readLegacyGroups(),
    plugins,
  };
}

function normalizeSnapshot(raw: unknown): NormalizedSnapshot | null {
  if (!raw || typeof raw !== 'object') return null;
  const version = (raw as { version?: unknown }).version;

  if (version === 3) {
    const snap = raw as WorkspaceSnapshotV3;
    return {
      instances: snap.instances ?? [],
      layout: snap.layout
        ? {
            ...snap.layout,
            // Older v3 snapshots stored a scalar stealFraction
            stealFraction: normalizeStealFraction(snap.layout.stealFraction),
            panelTypes: snap.layout.panelTypes ?? {},
            widgetKinds: snap.layout.widgetKinds ?? {},
          }
        : null,
      groups: snap.groups ?? {},
      plugins: snap.plugins ?? [],
      panelShortcuts: normalizePanelShortcuts(snap.panelShortcuts),
      lockedPanelIds: Array.isArray(snap.lockedPanelIds) ? snap.lockedPanelIds.filter(id => typeof id === 'string') : [],
      windows: snap.windows ?? [],
      panelBackgrounds: snap.panelBackgrounds && typeof snap.panelBackgrounds === 'object' ? snap.panelBackgrounds : {},
    };
  }

  if (version === 2) {
    return migrateV2(raw as SavedWorkspace);
  }

  return null;
}

// ─── Deserialize ─────────────────────────────────────────────────────────────

function checkpoint<T>(store: { getState: () => T; setState: (state: T) => unknown }) {
  const previous = store.getState();
  return () => store.setState(previous);
}

export function deserializeWorkspace(raw: unknown): void {
  validateWorkspace(raw);
  const snapshot = normalizeSnapshot(raw);
  if (!snapshot) throw new Error('This workspace cannot be restored.');
  const openIds = new Set(useInstanceStore.getState().instances.keys());
  const rollback = [
    checkpoint(useInstanceStore), checkpoint(useCodexStore), checkpoint(useGroupStore),
    checkpoint(useLayoutStore), checkpoint(usePluginStore), checkpoint(useWorkspaceWindowStore),
    checkpoint(useRecentPanelStore), checkpoint(useLlmChatStore), checkpoint(useOfficeGameStore),
    checkpoint(useAppearanceStore), checkpoint(usePanelLockStore), checkpoint(usePanelShortcutStore),
  ];
  let idMap: Map<string, string>;
  try {
    idMap = installWorkspace(snapshot);
    if (restoreBlocked) {
      restoreBlocked = false;
      reportStorageError('workspace');
    }
  } catch (error) {
    for (const restore of rollback.reverse()) {
      try { restore(); } catch (reason) { console.error('Could not restore store', reason); }
    }
    throw error;
  }

  // Only retire old sessions after the new layout and all panel stores agree.
  useWorkspaceHistoryStore.getState().clear();
  for (const id of openIds) {
    stopOpenCodeWatch(id);
    invoke('opencode_close', { id }).catch(() => {});
    stopAntigravityWatch(id);
    invoke('antigravity_close', { id }).catch(() => {});
    invoke('codex_close', { id }).catch(() => {});
    invoke('stream_kill', { id }).catch(() => {});
    invoke('pty_kill', { id }).catch(() => {});
    invoke('llm_destroy_session', { id }).catch(() => {});
  }
  const sleepingIds = [...idMap.values()].filter(id => useInstanceStore.getState().instances.get(id)?.hibernation?.sleeping);
  if (sleepingIds.length) void invoke('panel_hibernation_restore', { ids: sleepingIds }).catch(error => console.error('[hibernation] restore guard:', error));
  // Only transfer an existing grant along the exact restored panel mapping.
  // New/unrelated panels never inherit another conversation's app permissions.
  if (idMap.size && [...usePluginStore.getState().registry.values()].some(app => app.htmlPlugin && app.permissions?.panels.length)) {
    void invoke('html_plugin_remap_targets', { mapping: Object.fromEntries(idMap) })
      .catch(error => console.error('Could not restore HTML app panel permissions:', error));
  }
}

function installWorkspace(snapshot: NormalizedSnapshot) {
  const instances = new Map<string, ClaudeInstance>();
  const conversations = new Map<string, string>();
  // ONE id map: old instance id → freshly minted id. Widget, group and
  // plugin panel ids are stable across restarts and map to themselves.
  const idMap = new Map<string, string>();

  // Orphan purge. The store has been accumulating instances that nothing
  // references — panels closed while the old panel-limit bug leaked them,
  // stale entries re-saved by every autosave since. An instance is real only
  // if the snapshot's layout or a group points at it; the rest are dead
  // weight (~40 of them by now) and restoring them re-persists them forever.
  const referenced = new Set<string>(snapshot.layout?.tabOrder ?? []);
  for (const group of Object.values(snapshot.groups ?? {})) {
    for (const childId of group.childIds ?? []) referenced.add(childId);
  }
  const liveInstances =
    referenced.size > 0
      ? snapshot.instances.filter((inst) => referenced.has(inst.id))
      : snapshot.instances; // no layout info at all (legacy) — keep everything
  const dropped = snapshot.instances.length - liveInstances.length;
  if (dropped > 0) {
    console.warn(`[restore] dropped ${dropped} orphaned instance(s) not referenced by any tab or group`);
  }

  // Workspaces saved before session-id pinning can carry the same id on two
  // panels (the old newest-in-folder adoption). Restoring both would put two
  // processes on one JSONL, so only the first keeps the id.
  const seenSessionIds = new Set<string>();

  for (const inst of liveInstances) {
    // Its agent is still running under this id: keep it, so the panel can rejoin.
    const newId = isLivePanel(inst.id) && !useInstanceStore.getState().instances.has(inst.id) ? inst.id : crypto.randomUUID();
    const restored: ClaudeInstance = {
      id: newId, config: inst.config, name: inst.name,
      color: inst.color || INSTANCE_COLORS[instances.size % INSTANCE_COLORS.length],
      hibernation: normalizeHibernation(inst.hibernation),
      status: inst.hibernation?.sleeping ? 'stopped' : 'starting',
    };
    instances.set(newId, restored);
    if (inst.config.llmConfig) conversations.set(newId, inst.llmConversationId ?? inst.id);
    idMap.set(inst.id, newId);

    if (inst.config.agentProvider === 'opencode' && inst.opencodeDataId) {
      const identity = 'opencode:' + inst.opencodeDataId;
      if (!seenSessionIds.has(identity)) {
        Object.assign(restored, { opencodeSessionId: inst.opencodeSessionId, opencodeDataId: inst.opencodeDataId });
        seenSessionIds.add(identity);
      }
    }

    // Two panels must never share one agy conversation or transcript file: the
    // second copy keeps its settings but starts fresh.
    if (inst.config.agentProvider === 'antigravity' && (inst.antigravityDataId || inst.antigravityConversationId)) {
      const dataId = inst.antigravityDataId || crypto.randomUUID();
      const identity = 'antigravity:' + dataId;
      const conversation = inst.antigravityConversationId ? 'antigravity-conversation:' + inst.antigravityConversationId : null;
      if (!seenSessionIds.has(identity) && !(conversation && seenSessionIds.has(conversation))) {
        Object.assign(restored, { antigravityConversationId: inst.antigravityConversationId, antigravityDataId: dataId });
        seenSessionIds.add(identity);
        if (conversation) seenSessionIds.add(conversation);
      }
    }

    if (inst.config.agentProvider === 'codex' && inst.codexThreadId) {
      const identity = 'codex:' + inst.codexThreadId;
      if (!seenSessionIds.has(identity)) {
        Object.assign(restored, { codexThreadId: inst.codexThreadId,
          codexHasTurns: inst.codexHasTurns ?? true, codexResumable: true });
        seenSessionIds.add(identity);
      }
    }
    if (inst.claudeSessionId && seenSessionIds.has(inst.claudeSessionId)) {
      console.warn(
        `[restore] panel "${inst.name}" shared session ${inst.claudeSessionId.slice(0, 8)}… with another panel — starting it fresh`,
      );
    } else if (inst.claudeSessionId) {
      seenSessionIds.add(inst.claudeSessionId);
      restored.claudeSessionId = inst.claudeSessionId;
    }
  }

  const remapId = (id: string) => idMap.get(id) ?? id;

  // Recreate plugin instances under their saved (stable) panel ids
  const retainedPlugins = new Set(snapshot.plugins.map(p => p.id));
  for (const id of usePluginStore.getState().instances.keys()) {
    if (!retainedPlugins.has(id)) usePluginStore.getState().destroyInstance(id);
  }
  const deadIds = new Set<string>();
  const savedPluginIds = new Set<string>();
  for (const plugin of snapshot.plugins) {
    savedPluginIds.add(plugin.id);
    if(plugin.webApp?.name===plugin.pluginName) {
      try{usePluginStore.getState().restoreWebApp(plugin.webApp);}catch(error){console.warn('Could not restore web app definition:',error);}
    }
    const ok = usePluginStore.getState().restoreInstance(plugin.pluginName, plugin.id, plugin.title);
    if (ok && plugin.browserUrl) usePluginStore.getState().setBrowserUrl(plugin.id, plugin.browserUrl);
    if (ok && plugin.kept) usePluginStore.getState().setKept(plugin.id, true);
    if (ok && plugin.renamed && plugin.title) usePluginStore.getState().renameInstance(plugin.id, plugin.title);
    if (!ok) deadIds.add(plugin.id);
  }

  // Panels whose backing data is gone would render as ghosts — drop them
  if (snapshot.layout) {
    for (const [id, type] of Object.entries(snapshot.layout.panelTypes)) {
      if (type === 'plugin' && !savedPluginIds.has(id)) deadIds.add(id);
      if (type === 'group' && !(id in snapshot.groups)) deadIds.add(id);
    }
  }
  const keepId = (id: string) => !deadIds.has(id);

  // Restore groups (group ids stay stable; child ids are remapped)
  const newGroups = new Map<string, GroupState>();
  for (const [gid, sg] of Object.entries(snapshot.groups)) {
    const childIds = sg.childIds.map(remapId).filter(keepId);

    const panelRects = new Map<string, PanelRect>();
    for (const [oldId, rect] of Object.entries(sg.panelRects ?? {})) {
      const nid = remapId(oldId);
      if (keepId(nid)) panelRects.set(nid, rect);
    }

    let layoutConfig = sg.layoutConfig;
    if (layoutConfig) {
      layoutConfig = {
        ...layoutConfig,
        panelOrder: layoutConfig.panelOrder.map(remapId).filter(keepId),
      };
    }

    const focused = sg.focusedChildId ? remapId(sg.focusedChildId) : null;
    const active = sg.activeChildId ? remapId(sg.activeChildId) : null;

    newGroups.set(gid, {
      id: gid,
      name: sg.name,
      icon: sg.icon,
      color: sg.color,
      parentId: sg.parentId ?? null,
      childIds,
      layoutConfig,
      panelRects,
      focusedChildId: focused && childIds.includes(focused) ? focused : (childIds[0] ?? null),
      activeChildId: active && childIds.includes(active) ? active : (childIds[0] ?? null),
      stealFraction: normalizeStealFraction(sg.stealFraction),
      sidebarSlotFractions: Array.isArray(sg.sidebarSlotFractions) ? sg.sidebarSlotFractions.filter(f => Number.isFinite(f) && f > 0) : undefined,
      remotePeerId: sg.remotePeerId,
    });
  }
  useGroupStore.setState({ groups: new Map(), groupStack: [] });
  useGroupStore.getState().restoreGroups(newGroups);
  useWorkspaceWindowStore.setState({ windows: (snapshot.windows ?? []).filter(w =>
    typeof w.id === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(w.id) && newGroups.has(w.groupId)) });

  // Restore layout with remapped IDs
  if (snapshot.layout) {
    const layout = snapshot.layout;

    const newTabOrder = layout.tabOrder.map(remapId).filter(keepId);

    const remappedActive = layout.activeTabId ? remapId(layout.activeTabId) : null;
    const remappedFocused = layout.focusedId ? remapId(layout.focusedId) : null;
    const newActiveTabId = remappedActive === null
      ? null
      : (newTabOrder.includes(remappedActive) ? remappedActive : (newTabOrder[0] ?? null));
    const newFocusedId = remappedFocused === null
      ? null
      : (newTabOrder.includes(remappedFocused) ? remappedFocused : (newTabOrder[0] ?? null));

    const stealFraction = normalizeStealFraction(layout.stealFraction);

    let newLayoutConfig = layout.layoutConfig;
    if (newLayoutConfig) {
      newLayoutConfig = {
        ...newLayoutConfig,
        panelOrder: newLayoutConfig.panelOrder.map(remapId).filter(keepId),
      };
    }

    let newPanelRects = new Map<string, PanelRect>();
    for (const [oldId, rect] of Object.entries(layout.panelRects ?? {})) {
      const nid = remapId(oldId);
      if (keepId(nid)) newPanelRects.set(nid, rect);
    }

    const slotFractions = Array.isArray(layout.sidebarSlotFractions)
      ? layout.sidebarSlotFractions.filter((f) => Number.isFinite(f) && f > 0)
      : [];

    // Guard: if the saved config/rects no longer cover the tab set (e.g. a
    // panel was moved to root while inside a group), fall back to a default
    if (newTabOrder.length > 0) {
      if (!newLayoutConfig || newLayoutConfig.panelOrder.length !== newTabOrder.length || newLayoutConfig.panelOrder.some(id => !newTabOrder.includes(id))) {
        newLayoutConfig = getDefaultConfig(newTabOrder, newFocusedId, layout.layoutConfig);
      }
      if (newPanelRects.size !== newTabOrder.length || newTabOrder.some(id => !newPanelRects.has(id))) {
        newPanelRects = computeRects(newLayoutConfig, newFocusedId, stealFraction, slotFractions);
      }
    }

    const newPanelTypes: Record<string, PanelType> = {};
    for (const [oldId, type] of Object.entries(layout.panelTypes)) {
      const nid = remapId(oldId);
      if (keepId(nid)) newPanelTypes[nid] = type;
    }

    const newWidgetKinds: Record<string, string> = {};
    for (const [oldId, kind] of Object.entries(layout.widgetKinds)) {
      const nid = remapId(oldId);
      if (keepId(nid)) newWidgetKinds[nid] = kind;
    }

    useLayoutStore.getState().restoreLayout(
      newTabOrder,
      newActiveTabId,
      newFocusedId,
      newLayoutConfig,
      newPanelRects,
      stealFraction,
      newPanelTypes,
      newWidgetKinds,
      slotFractions,
    );
  } else {
    useLayoutStore.getState().restoreLayout([], null, null, null, new Map(), {x: 0.5, y: 0.5}, {}, {}, []);
    // No saved layout: add panels for each instance
    for (const inst of snapshot.instances) {
      const newId = idMap.get(inst.id);
      if (newId) {
        useLayoutStore.getState().addPanel(newId, inst.config.llmConfig ? 'llm' : 'terminal');
      }
    }
  }

  // An invalid window entry must never strand its hidden root group.
  const windowRoots = new Set(useWorkspaceWindowStore.getState().windows.map(w => w.groupId));
  for (const saved of snapshot.windows ?? []) {
    if (newGroups.has(saved.groupId) && !windowRoots.has(saved.groupId)) ensurePanelAtLevel(saved.groupId, null, 'group');
  }

  useRecentPanelStore.getState().remap(idMap);
  useOfficeGameStore.getState().remapPanels(idMap);
  const openPanels = new Set([...useLayoutStore.getState().tabOrder, ...[...newGroups.values()].flatMap(group => group.childIds)]);
  useAppearanceStore.getState().restorePanels(snapshot.panelBackgrounds ?? {}, idMap, new Set([...openPanels, ...newGroups.keys()]));
  usePanelLockStore.setState({ lockedIds: new Set((snapshot.lockedPanelIds ?? []).map(remapId).filter(id => openPanels.has(id))) });
  usePanelShortcutStore.getState().restore(Object.fromEntries(
    Object.entries(snapshot.panelShortcuts ?? {}).map(([number, id]) => [number, remapId(id)])
      .filter(([, id]) => openPanels.has(id)),
  ));
  useLlmChatStore.getState().remapConversations(conversations);
  useCodexStore.setState({ sessions: {}, events: {}, hydrated: {} });
  useInstanceStore.setState({ instances });
  return idMap;
}

// ─── Restore (once per app lifetime) ─────────────────────────────────────────

// Module-level guard: double-mount / StrictMode / App remount can never
// restore twice.
let restored = false;
let restoreBlocked = false;

export function restoreOnce(): void {
  if (restored) return;
  restored = true;

  try {
    const raw = keptWorkspace() ?? localStorage.getItem(AUTOSAVE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw);
    deserializeWorkspace(parsed);
    if (parsed.version === 2) scheduleSave();
  } catch (err) {
    restoreBlocked = true;
    reportStorageError('workspace', 'Could not restore the saved workspace. Autosave is paused to protect it. Load a valid workspace to resume.');
    console.error('Failed to restore auto-save:', err);
  }
}

// ─── Save ────────────────────────────────────────────────────────────────────

let saveTimer: ReturnType<typeof setTimeout> | null = null;

export function cancelScheduledSave(): void {
  if (saveTimer !== null) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
}

// What was written last. Most changes of the stores change nothing in here.
let kept = '';
let saved = '';

/** Synchronously write the current workspace to localStorage. A restart saves it
 *  even with autosave off: the same panels are expected back a moment later. */
export function saveNow(moment: 'change' | 'close' | 'restart' = 'change'): void {
  cancelScheduledSave();
  if (!restored || restoreBlocked) return;
  try {
    const snapshot = JSON.stringify(serializeWorkspace(moment !== 'change'));
    // Survives a display crash, also when nothing may be saved to disk.
    if (snapshot !== kept) {
      kept = snapshot;
      void invoke('workspace_keep', { snapshot }).catch(() => { kept = ''; });
    }
    if (moment !== 'restart' && !useSettingsStore.getState().settings.autoSave) return;
    if (snapshot !== saved || localStorage.getItem(AUTOSAVE_KEY) === null) {
      saved = '';
      localStorage.setItem(AUTOSAVE_KEY, snapshot);
      saved = snapshot;
    }
    reportStorageError('workspace');
  } catch (err) {
    reportStorageError('workspace', 'Workspace autosave failed. Save a copy before closing TesaWorks.');
    console.error('Auto-save failed:', err);
  }
}

/** Debounced save (300ms trailing) — call on every store mutation. */
export function scheduleSave(): void {
  cancelScheduledSave();
  if (restoreBlocked) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    saveNow();
  }, SAVE_DEBOUNCE_MS);
}
