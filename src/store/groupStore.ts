import { create } from 'zustand';
import type { LayoutConfig, PanelRect, StealFraction } from '../types/session';
import { useLayoutStore, getDefaultConfig, computeRects, type PanelType } from './layoutStore';
import { usePanelShortcutStore } from './panelShortcutStore';

// ─── Types ───────────────────────────────────────────────────────────────────

export interface GroupState {
  id: string;
  name: string;
  icon?: string;
  color?: string;
  parentId: string | null; // null = root level
  childIds: string[]; // ordered list of child panel IDs
  layoutConfig: LayoutConfig | null;
  panelRects: Map<string, PanelRect>;
  focusedChildId: string | null;
  activeChildId: string | null;
  stealFraction: StealFraction;
  sidebarSlotFractions?: number[];
  /** Shows the workspace of this paired computer, or a folder in it. */
  remotePeerId?: string;
}

export interface BreadcrumbSegment {
  id: string | null; // null = root (Main)
  name: string;
}

// ─── Module-level EMPTY constants (React 19 + Zustand infinite loop prevention)

const EMPTY_GROUP_STACK: string[] = [];
const EMPTY_CHILDREN: string[] = [];
const EMPTY_BREADCRUMB: BreadcrumbSegment[] = [];

// ─── Persistence ─────────────────────────────────────────────────────────────
// Group persistence is owned by lib/workspaceSerializer.ts (the single source
// of truth for the whole workspace). The legacy 'tessera-groups' key is
// read there once for migration.

// ─── Layout Sync (swap layout state when entering/exiting groups) ────────────

export interface SavedLayoutState {
  tabOrder: string[];
  activeTabId: string | null;
  focusedId: string | null;
  layoutConfig: LayoutConfig | null;
  panelRects: Map<string, PanelRect>;
  stealFraction: StealFraction;
  panelTypes: Record<string, PanelType>;
  widgetKinds: Record<string, string>;
  sidebarSlotFractions?: number[];
}

const MAX_LAYOUT_STACK_DEPTH = 50;

const savedLayoutStack: SavedLayoutState[] =
  (globalThis as any).__savedLayoutStack ??= [];

function captureLayout(): SavedLayoutState {
  const ls = useLayoutStore.getState();
  return {
    tabOrder: ls.tabOrder,
    activeTabId: ls.activeTabId,
    focusedId: ls.focusedId,
    layoutConfig: ls.layoutConfig,
    panelRects: ls.panelRects,
    stealFraction: ls.stealFraction,
    panelTypes: { ...ls.panelTypes },
    widgetKinds: { ...ls.widgetKinds },
    sidebarSlotFractions: ls.sidebarSlotFractions,
  };
}

function applyLayoutFromGroup(group: GroupState) {
  const ls = useLayoutStore.getState();
  const childIds = group.childIds;

  if (childIds.length === 0) {
    ls.restoreLayout([], null, null, null, new Map(), { x: 0.5, y: 0.5 }, ls.panelTypes, ls.widgetKinds);
    return;
  }

  // Recompute when the stored config no longer covers the child set
  // (e.g. a panel was moved into this group while it wasn't open)
  const config = group.layoutConfig && group.layoutConfig.panelOrder.length === childIds.length
    ? group.layoutConfig
    : getDefaultConfig(childIds, group.focusedChildId, group.layoutConfig);
  const rects = group.panelRects.size === childIds.length
    ? group.panelRects
    : computeRects(config, group.focusedChildId, group.stealFraction, group.sidebarSlotFractions ?? []);

  ls.restoreLayout(
    childIds,
    group.activeChildId ?? childIds[0] ?? null,
    group.focusedChildId ?? childIds[0] ?? null,
    config,
    rects,
    group.stealFraction,
    ls.panelTypes,
    ls.widgetKinds,
    group.sidebarSlotFractions ?? [],
  );
}

function restoreLayoutFromSaved(saved: SavedLayoutState) {
  const ls = useLayoutStore.getState();
  // Merge saved panelTypes/widgetKinds with current — saved types take priority
  // so that type info survives even if current state was wiped (e.g. empty tabOrder)
  const mergedTypes = { ...saved.panelTypes, ...ls.panelTypes };
  const mergedKinds = { ...saved.widgetKinds, ...ls.widgetKinds };

  // Recompute when the saved config no longer covers the tab set
  // (e.g. a panel was moved to this level via movePanelToLevel)
  let config = saved.layoutConfig;
  let rects = saved.panelRects;
  if (saved.tabOrder.length > 0) {
    if (!config || config.panelOrder.length !== saved.tabOrder.length) {
      config = getDefaultConfig(saved.tabOrder, saved.focusedId, config);
    }
    if (rects.size !== saved.tabOrder.length) {
      rects = computeRects(config, saved.focusedId, saved.stealFraction, ls.sidebarSlotFractions);
    }
  }

  ls.restoreLayout(
    saved.tabOrder,
    saved.activeTabId,
    saved.focusedId,
    config,
    rects,
    saved.stealFraction,
    mergedTypes,
    mergedKinds,
    saved.sidebarSlotFractions ?? ls.sidebarSlotFractions,
  );
}

/** Membership changed off screen. Keep the chosen divider sizes and the order
 * of the panels that stay; the missing panels make the next visit recompute. */
function withoutPanels(config: LayoutConfig | null, removed: (id: string) => boolean): LayoutConfig | null {
  return config && { ...config, panelOrder: config.panelOrder.filter(id => !removed(id)), slotRects: undefined };
}

/** Save current layoutStore state back into a group's fields */
function syncLayoutToGroup(
  groups: Map<string, GroupState>,
  groupId: string,
): Map<string, GroupState> {
  const ls = useLayoutStore.getState();
  const group = groups.get(groupId);
  if (!group) return groups;

  const updated = new Map(groups);
  updated.set(groupId, {
    ...group,
    childIds: ls.tabOrder,
    activeChildId: ls.activeTabId,
    focusedChildId: ls.focusedId,
    layoutConfig: ls.layoutConfig,
    panelRects: ls.panelRects,
    stealFraction: ls.stealFraction,
    sidebarSlotFractions: ls.sidebarSlotFractions,
  });
  return updated;
}

/**
 * Snapshot for workspace serialization: the full groups map (with the live
 * layout synced into the currently open group) plus the root-level layout
 * when we're currently inside a group (the root layout then sits at the
 * bottom of the saved layout stack).
 */
export function captureGroupSnapshot(): {
  groups: Map<string, GroupState>;
  rootLayout: SavedLayoutState | null;
} {
  const state = useGroupStore.getState();
  if (state.groupStack.length === 0) {
    return { groups: state.groups, rootLayout: null };
  }
  const currentGroupId = state.groupStack[state.groupStack.length - 1];
  const groups = syncLayoutToGroup(state.groups, currentGroupId);
  // Ancestors can also have unsaved live layouts while navigating deeper.
  state.groupStack.slice(0, -1).forEach((id, index) => {
    const saved = savedLayoutStack[index + 1];
    const group = groups.get(id);
    if (saved && group) groups.set(id, {
      ...group,
      childIds: saved.tabOrder,
      layoutConfig: saved.layoutConfig,
      panelRects: saved.panelRects,
      focusedChildId: saved.focusedId,
      activeChildId: saved.activeTabId,
      stealFraction: saved.stealFraction,
      sidebarSlotFractions: saved.sidebarSlotFractions,
    });
  });
  const rootLayout = savedLayoutStack.length > 0 ? savedLayoutStack[0] : null;
  return { groups, rootLayout };
}

/** All panels, including those in closed groups and saved ancestor layouts. */
export function getPanelLocations(snapshot = captureGroupSnapshot()): Map<string, string | null> {
  const locations = new Map<string, string | null>();
  for (const id of snapshot.rootLayout?.tabOrder ?? useLayoutStore.getState().tabOrder) {
    locations.set(id, null);
  }
  for (const group of snapshot.groups.values()) {
    for (const id of group.childIds) locations.set(id, group.id);
  }
  return locations;
}

/** Update one level without navigating away from the user's current panel.
 * Also updates saved ancestors so history survives entering/exiting groups. */
export function updateLevelLayout(parentId: string | null, patch: Partial<Pick<SavedLayoutState,
  'tabOrder' | 'activeTabId' | 'focusedId' | 'layoutConfig' | 'panelRects' | 'stealFraction' | 'sidebarSlotFractions'>>) {
  const state = useGroupStore.getState();
  if (parentId === state.getCurrentGroupId()) {
    useLayoutStore.setState(patch);
    return;
  }
  const stackIndex = parentId === null ? 0 : state.groupStack.indexOf(parentId) + 1;
  if ((parentId === null || stackIndex > 0) && savedLayoutStack[stackIndex]) {
    savedLayoutStack[stackIndex] = { ...savedLayoutStack[stackIndex], ...patch };
  }
  if (parentId !== null && state.groups.has(parentId)) {
    const { tabOrder, activeTabId, focusedId, ...geometry } = patch;
    useGroupStore.setState(current => ({ groups: new Map(current.groups).set(parentId, {
      ...current.groups.get(parentId)!, ...geometry, ...(tabOrder ? { childIds: tabOrder } : {}),
      ...(activeTabId !== undefined ? { activeChildId: activeTabId } : {}), ...(focusedId !== undefined ? { focusedChildId: focusedId } : {}),
    }) }));
  }
}

export function canMovePanelToLevel(
  panelId: string,
  targetGroupId: string | null,
  snapshot = captureGroupSnapshot(),
): boolean {
  const source = getPanelLocations(snapshot).get(panelId);
  if (source === undefined || source === targetGroupId) return false;
  const { groups } = snapshot;
  // LAN groups mirror another computer's workspace; local moves cannot edit it.
  // A panel of this computer that was opened there may leave.
  if (useLayoutStore.getState().panelTypes[panelId] === 'remote' || groups.get(panelId)?.remotePeerId) return false;
  if (targetGroupId !== null && (!groups.has(targetGroupId) || groups.get(targetGroupId)?.remotePeerId)) return false;
  // Moving an open ancestor would invalidate the navigation stack.
  if (useGroupStore.getState().groupStack.includes(panelId)) return false;
  const visited = new Set<string>();
  let ancestor = targetGroupId;
  while (ancestor !== null) {
    if (ancestor === panelId || visited.has(ancestor)) return false;
    visited.add(ancestor);
    ancestor = groups.get(ancestor)?.parentId ?? null;
  }
  return true;
}

/** Attach a discovered panel without changing the user's navigation level. */
export function ensurePanelAtLevel(panelId: string, parentId: string | null, type: PanelType) {
  const store = useGroupStore.getState();
  const layout = useLayoutStore.getState();
  if (layout.panelTypes[panelId] !== type) {
    useLayoutStore.setState({ panelTypes: { ...layout.panelTypes, [panelId]: type } });
  }
  if (parentId !== null) store.addToGroup(parentId, panelId);
  if (store.getCurrentGroupId() === parentId) {
    if (!layout.tabOrder.includes(panelId)) useLayoutStore.getState().addPanel(panelId, type, true);
    return;
  }
  const index = parentId === null ? 0 : store.groupStack.indexOf(parentId) + 1;
  if (parentId !== null && index === 0) return;
  const saved = savedLayoutStack[index];
  if (saved && !saved.tabOrder.includes(panelId)) {
    savedLayoutStack[index] = { ...saved, tabOrder: [...saved.tabOrder, panelId] };
  }
}

/** Remove closed views from every navigation level, including saved ancestors. */
export function removePanelsFromWorkspace(panelIds: Iterable<string>) {
  const ids = new Set(panelIds);
  usePanelShortcutStore.getState().removePanels(ids);
  const withoutTypes = <T,>(values: Record<string, T>) => Object.fromEntries(
    Object.entries(values).filter(([id]) => !ids.has(id)),
  );
  for (const id of useLayoutStore.getState().tabOrder) {
    if (ids.has(id)) useLayoutStore.getState().removePanel(id);
  }
  const layout = useLayoutStore.getState();
  if (Object.keys(layout.panelTypes).some(id => ids.has(id)) || Object.keys(layout.widgetKinds).some(id => ids.has(id))) {
    useLayoutStore.setState({ panelTypes: withoutTypes(layout.panelTypes), widgetKinds: withoutTypes(layout.widgetKinds) });
  }
  savedLayoutStack.forEach((saved, index) => {
    const tabOrder = saved.tabOrder.filter(id => !ids.has(id));
    const changed = tabOrder.length !== saved.tabOrder.length;
    savedLayoutStack[index] = {
      ...saved, tabOrder,
      activeTabId: ids.has(saved.activeTabId ?? '') ? (tabOrder[0] ?? null) : saved.activeTabId,
      focusedId: ids.has(saved.focusedId ?? '') ? (tabOrder[0] ?? null) : saved.focusedId,
      layoutConfig: changed ? withoutPanels(saved.layoutConfig, id => ids.has(id)) : saved.layoutConfig,
      panelRects: changed ? new Map() : saved.panelRects,
      panelTypes: withoutTypes(saved.panelTypes), widgetKinds: withoutTypes(saved.widgetKinds),
    };
  });
  useGroupStore.setState(state => {
    const groups = new Map(state.groups);
    let changed = false;
    for (const [id, group] of groups) {
      if (ids.has(id)) { groups.delete(id); changed = true; continue; }
      const childIds = group.childIds.filter(child => !ids.has(child));
      if (childIds.length === group.childIds.length) continue;
      changed = true;
      groups.set(id, { ...group, childIds, layoutConfig: withoutPanels(group.layoutConfig, child => ids.has(child)), panelRects: new Map(),
        focusedChildId: ids.has(group.focusedChildId ?? '') ? (childIds[0] ?? null) : group.focusedChildId,
        activeChildId: ids.has(group.activeChildId ?? '') ? (childIds[0] ?? null) : group.activeChildId,
      });
    }
    return changed ? { groups } : state;
  });
}

// ─── Group Counter (anchored to globalThis for HMR survival)

const groupCounter: { value: number } = (globalThis as any).__groupCounter ??= { value: 0 };

// ─── Store ───────────────────────────────────────────────────────────────────

interface GroupStoreState {
  groups: Map<string, GroupState>;
  groupStack: string[];
  transitionDirection: 'enter' | 'exit' | null;
  transitionGroupId: string | null;

  // Navigation
  enterGroup: (groupId: string) => void;
  commitEnterGroup: () => void;
  exitGroup: () => void;
  jumpToLevel: (groupId: string | null) => void;
  clearTransition: () => void;

  // Group CRUD
  createGroup: (parentId: string | null, name?: string) => string;
  renameGroup: (groupId: string, name: string) => void;
  setGroupColor: (groupId: string, color: string) => void;
  deleteGroup: (groupId: string) => void;
  restoreGroups: (groups: Map<string, GroupState>) => void;

  // Panel management within groups
  addToGroup: (groupId: string, panelId: string) => void;
  removeFromGroup: (groupId: string, panelId: string) => void;
  moveToGroup: (panelId: string, fromGroupId: string | null, toGroupId: string | null) => void;
  movePanelToLevel: (panelId: string, targetGroupId: string | null) => void;

  // Update group layout state
  setGroupLayoutConfig: (groupId: string, config: LayoutConfig | null) => void;
  setGroupPanelRects: (groupId: string, rects: Map<string, PanelRect>) => void;
  setGroupFocusedChild: (groupId: string, childId: string | null) => void;
  setGroupActiveChild: (groupId: string, childId: string | null) => void;
  setGroupStealFraction: (groupId: string, fraction: StealFraction) => void;

  // Current view helpers (computed, not stored)
  getCurrentGroupId: () => string | null;
  getCurrentChildren: () => string[];
  getBreadcrumb: () => BreadcrumbSegment[];
}

export const useGroupStore = create<GroupStoreState>((set, get) => ({
  groups: new Map(),
  groupStack: [], // Always start at root; layout sync state is lost across reloads
  transitionDirection: null,
  transitionGroupId: null,

  clearTransition: () => set({ transitionDirection: null, transitionGroupId: null }),

  // ─── Navigation ──────────────────────────────────────────────────────

  enterGroup: (groupId: string) => {
    const state = get();
    if (!state.groups.has(groupId)) return;
    if (state.groupStack[state.groupStack.length - 1] === groupId) return;
    // Signal animation intent — MosaicLayout will call commitEnterGroup after animation
    set({ transitionDirection: 'enter', transitionGroupId: groupId });
  },

  commitEnterGroup: () => {
    const state = get();
    const groupId = state.transitionGroupId;
    if (!groupId || state.transitionDirection !== 'enter') return;
    if (!state.groups.has(groupId)) {
      set({ transitionDirection: null, transitionGroupId: null });
      return;
    }

    // Save current layout before entering
    if (savedLayoutStack.length >= MAX_LAYOUT_STACK_DEPTH) {
      savedLayoutStack.shift();
    }
    savedLayoutStack.push(captureLayout());

    // Load group's children into layoutStore
    const group = state.groups.get(groupId)!;
    applyLayoutFromGroup(group);

    const newStack = [...state.groupStack, groupId];
    set({ groupStack: newStack, transitionDirection: null, transitionGroupId: null });
  },

  exitGroup: () => {
    const state = get();
    if (state.groupStack.length === 0) return;

    // Save current layout back to the group we're leaving
    const currentGroupId = state.groupStack[state.groupStack.length - 1];
    const newGroups = syncLayoutToGroup(state.groups, currentGroupId);

    // Restore previous layout
    const saved = savedLayoutStack.pop();
    if (saved) restoreLayoutFromSaved(saved);

    const newStack = state.groupStack.slice(0, -1);
    set({ groups: newGroups, groupStack: newStack, transitionDirection: 'exit', transitionGroupId: currentGroupId });
  },

  jumpToLevel: (groupId: string | null) => {
    const state = get();
    if (state.groupStack.length === 0) return; // Already at root

    // Save every level we're leaving, not only the innermost one: the groups in
    // between keep their live layout on the saved stack that is dropped below.
    const currentGroupId = state.groupStack[state.groupStack.length - 1];
    const newGroups = captureGroupSnapshot().groups;

    if (groupId === null) {
      // Jump to root — restore the bottom of the saved stack
      const rootSaved = savedLayoutStack.length > 0 ? savedLayoutStack[0] : null;
      savedLayoutStack.length = 0;
      if (rootSaved) restoreLayoutFromSaved(rootSaved);

      set({ groups: newGroups, groupStack: [], transitionDirection: 'exit', transitionGroupId: currentGroupId });
      return;
    }

    const idx = state.groupStack.indexOf(groupId);
    if (idx === -1) return;

    // Restore the target group's layout from saved stack
    // savedLayoutStack[idx+1] is the layout that was active when inside groupStack[idx]
    const targetSaved = idx + 1 < savedLayoutStack.length ? savedLayoutStack[idx + 1] : null;
    savedLayoutStack.length = idx + 1; // Keep only ancestors
    if (targetSaved) restoreLayoutFromSaved(targetSaved);

    const newStack = state.groupStack.slice(0, idx + 1);
    set({ groups: newGroups, groupStack: newStack, transitionDirection: 'exit', transitionGroupId: currentGroupId });
  },

  // ─── Group CRUD ──────────────────────────────────────────────────────

  createGroup: (parentId: string | null, name?: string) => {
    groupCounter.value++;
    const id = `group-${Date.now()}-${groupCounter.value}`;
    const state = get();

    const newGroup: GroupState = {
      id,
      name: name ?? `Group ${groupCounter.value}`,
      parentId,
      childIds: [],
      layoutConfig: null,
      panelRects: new Map(),
      focusedChildId: null,
      activeChildId: null,
      stealFraction: { x: 0.5, y: 0.5 },
    };

    const newGroups = new Map(state.groups);
    newGroups.set(id, newGroup);

    // If parent is a group, add to parent's childIds
    if (parentId !== null) {
      const parent = newGroups.get(parentId);
      if (parent) {
        newGroups.set(parentId, {
          ...parent,
          childIds: [...parent.childIds, id],
        });
      }
    }

    set({ groups: newGroups });
    return id;
  },

  renameGroup: (groupId: string, name: string) => {
    const state = get();
    const group = state.groups.get(groupId);
    if (!group) return;

    const newGroups = new Map(state.groups);
    newGroups.set(groupId, { ...group, name });
    set({ groups: newGroups });
  },

  setGroupColor: (groupId: string, color: string) => {
    const group = get().groups.get(groupId);
    if (group) set({ groups: new Map(get().groups).set(groupId, { ...group, color }) });
  },

  deleteGroup: (groupId: string) => {
    const state = get();
    const group = state.groups.get(groupId);
    if (!group) return;

    const newGroups = new Map(state.groups);

    // Move children to parent group (splice in place of the deleted group)
    if (group.parentId !== null) {
      const parent = newGroups.get(group.parentId);
      if (parent) {
        const idx = parent.childIds.indexOf(groupId);
        const newChildIds = [...parent.childIds];
        if (idx !== -1) {
          newChildIds.splice(idx, 1, ...group.childIds);
        }
        newGroups.set(group.parentId, {
          ...parent,
          childIds: newChildIds,
        });
      }
    }

    // Re-adopt the deleted group's children into the current view. force=true:
    // these panels already exist, so refusing over the limit would orphan them
    // and the workspace purge would then delete them for good.
    const ls = useLayoutStore.getState();
    for (const childId of group.childIds) {
      if (!ls.tabOrder.includes(childId)) {
        const pt = ls.panelTypes[childId] ?? 'terminal';
        ls.addPanel(childId, pt, true);
      }
    }

    // Delete the group itself
    newGroups.delete(groupId);

    // Clean up groupStack if we're inside the deleted group
    let newStack = state.groupStack;
    const stackIdx = newStack.indexOf(groupId);
    if (stackIdx !== -1) {
      newStack = newStack.slice(0, stackIdx);
      // Restore layout to the level before the deleted group
      if (savedLayoutStack.length > stackIdx) {
        const saved = savedLayoutStack[stackIdx];
        savedLayoutStack.length = stackIdx;
        if (saved) restoreLayoutFromSaved(saved);
      }
    }

    set({ groups: newGroups, groupStack: newStack });
  },

  restoreGroups: (groups: Map<string, GroupState>) => {
    // Merge restored groups over any existing ones (restored ids win) and
    // reset navigation to root — the restored layout is the root layout
    const state = get();
    const merged = new Map(state.groups);
    for (const [id, group] of groups) {
      merged.set(id, group);
    }
    savedLayoutStack.length = 0;
    set({ groups: merged, groupStack: [], transitionDirection: null, transitionGroupId: null });
  },

  // ─── Panel Management ────────────────────────────────────────────────

  addToGroup: (groupId: string, panelId: string) => {
    const state = get();
    const group = state.groups.get(groupId);
    if (!group) return;
    if (group.childIds.includes(panelId)) return;

    const newGroups = new Map(state.groups);
    newGroups.set(groupId, {
      ...group,
      childIds: [...group.childIds, panelId],
    });
    set({ groups: newGroups });
  },

  removeFromGroup: (groupId: string, panelId: string) => {
    const state = get();
    const group = state.groups.get(groupId);
    if (!group) return;

    const newChildIds = group.childIds.filter((id) => id !== panelId);
    const newGroups = new Map(state.groups);
    newGroups.set(groupId, {
      ...group,
      childIds: newChildIds,
      focusedChildId: group.focusedChildId === panelId
        ? (newChildIds[0] ?? null)
        : group.focusedChildId,
      activeChildId: group.activeChildId === panelId
        ? (newChildIds[0] ?? null)
        : group.activeChildId,
    });
    set({ groups: newGroups });
  },

  moveToGroup: (panelId: string, fromGroupId: string | null, toGroupId: string | null) => {
    const state = get();
    const newGroups = new Map(state.groups);

    // Remove from source group
    if (fromGroupId !== null) {
      const fromGroup = newGroups.get(fromGroupId);
      if (fromGroup) {
        const newChildIds = fromGroup.childIds.filter((id) => id !== panelId);
        newGroups.set(fromGroupId, {
          ...fromGroup,
          childIds: newChildIds,
          focusedChildId: fromGroup.focusedChildId === panelId
            ? (newChildIds[0] ?? null)
            : fromGroup.focusedChildId,
          activeChildId: fromGroup.activeChildId === panelId
            ? (newChildIds[0] ?? null)
            : fromGroup.activeChildId,
        });
      }
    }

    // Add to destination group
    if (toGroupId !== null) {
      const toGroup = newGroups.get(toGroupId);
      if (toGroup && !toGroup.childIds.includes(panelId)) {
        newGroups.set(toGroupId, {
          ...toGroup,
          childIds: [...toGroup.childIds, panelId],
        });
      }
    }

    set({ groups: newGroups });
  },

  movePanelToLevel: (panelId: string, targetGroupId: string | null) => {
    const snapshot = captureGroupSnapshot();
    if (!canMovePanelToLevel(panelId, targetGroupId, snapshot)) return;
    const sourceGroupId = getPanelLocations(snapshot).get(panelId)!;
    const currentGroupId = get().getCurrentGroupId();
    const ls = useLayoutStore.getState();
    const panelType = ls.panelTypes[panelId] ?? 'terminal';
    const widgetKind = ls.widgetKinds[panelId];
    const groups = new Map(snapshot.groups);
    for (const groupId of [sourceGroupId, targetGroupId]) {
      if (groupId === null) continue;
      const group = groups.get(groupId)!;
      const childIds = groupId === sourceGroupId
        ? group.childIds.filter(id => id !== panelId)
        : [...group.childIds, panelId];
      groups.set(groupId, {
        ...group, childIds, layoutConfig: withoutPanels(group.layoutConfig, id => id === panelId), panelRects: new Map(),
        focusedChildId: childIds.includes(group.focusedChildId ?? '') ? group.focusedChildId : (childIds[0] ?? null),
        activeChildId: childIds.includes(group.activeChildId ?? '') ? group.activeChildId : (childIds[0] ?? null),
      });
    }
    const movedGroup = groups.get(panelId);
    if (movedGroup) groups.set(panelId, { ...movedGroup, parentId: targetGroupId });

    // Update every saved ancestor so entering/exiting cannot resurrect the old
    // membership or discard a panel pulled into the currently open group.
    savedLayoutStack.forEach((saved, index) => {
      const levelId = index === 0 ? null : get().groupStack[index - 1];
      if (levelId !== sourceGroupId && levelId !== targetGroupId) return;
      const tabOrder = levelId === sourceGroupId
        ? saved.tabOrder.filter(id => id !== panelId)
        : [...saved.tabOrder.filter(id => id !== panelId), panelId];
      savedLayoutStack[index] = {
        ...saved, tabOrder, layoutConfig: withoutPanels(saved.layoutConfig, id => id === panelId), panelRects: new Map(),
        focusedId: tabOrder.includes(saved.focusedId ?? '') ? saved.focusedId : (tabOrder[0] ?? null),
        activeTabId: tabOrder.includes(saved.activeTabId ?? '') ? saved.activeTabId : (tabOrder[0] ?? null),
      };
    });

    if (sourceGroupId === currentGroupId) {
      ls.removePanel(panelId);
      // Removing from a layout must not erase the type of a moved panel.
      useLayoutStore.setState(state => ({
        panelTypes: { ...state.panelTypes, [panelId]: panelType },
        widgetKinds: widgetKind === undefined ? state.widgetKinds : { ...state.widgetKinds, [panelId]: widgetKind },
      }));
    }
    if (targetGroupId === currentGroupId) {
      // This panel already exists; the new-panel limit must not strand it.
      useLayoutStore.getState().addPanel(panelId, panelType, true);
      useLayoutStore.getState().setActiveTab(panelId);
    }
    set({ groups });
  },

  // ─── Group Layout State ──────────────────────────────────────────────

  setGroupLayoutConfig: (groupId: string, config: LayoutConfig | null) => {
    const state = get();
    const group = state.groups.get(groupId);
    if (!group) return;
    if (group.layoutConfig === config) return;
    const newGroups = new Map(state.groups);
    newGroups.set(groupId, { ...group, layoutConfig: config });
    set({ groups: newGroups });
  },

  setGroupPanelRects: (groupId: string, rects: Map<string, PanelRect>) => {
    const state = get();
    const group = state.groups.get(groupId);
    if (!group) return;
    const newGroups = new Map(state.groups);
    newGroups.set(groupId, { ...group, panelRects: rects });
    set({ groups: newGroups });
  },

  setGroupFocusedChild: (groupId: string, childId: string | null) => {
    const state = get();
    const group = state.groups.get(groupId);
    if (!group) return;
    if (group.focusedChildId === childId) return;
    const newGroups = new Map(state.groups);
    newGroups.set(groupId, { ...group, focusedChildId: childId });
    set({ groups: newGroups });
  },

  setGroupActiveChild: (groupId: string, childId: string | null) => {
    const state = get();
    const group = state.groups.get(groupId);
    if (!group) return;
    if (group.activeChildId === childId) return;
    const newGroups = new Map(state.groups);
    newGroups.set(groupId, { ...group, activeChildId: childId });
    set({ groups: newGroups });
  },

  setGroupStealFraction: (groupId: string, fraction: StealFraction) => {
    const state = get();
    const group = state.groups.get(groupId);
    if (!group) return;
    if (group.stealFraction === fraction) return;
    const newGroups = new Map(state.groups);
    newGroups.set(groupId, { ...group, stealFraction: fraction });
    set({ groups: newGroups });
  },

  // ─── Computed Helpers ────────────────────────────────────────────────

  getCurrentGroupId: () => {
    const { groupStack } = get();
    if (groupStack.length === 0) return null;
    return groupStack[groupStack.length - 1];
  },

  getCurrentChildren: () => {
    const state = get();
    if (state.groupStack.length === 0) return EMPTY_CHILDREN;
    const currentId = state.groupStack[state.groupStack.length - 1];
    const group = state.groups.get(currentId);
    return group?.childIds ?? EMPTY_CHILDREN;
  },

  getBreadcrumb: () => {
    const state = get();
    if (state.groupStack.length === 0) return EMPTY_BREADCRUMB;

    const segments: BreadcrumbSegment[] = [{ id: null, name: 'Main' }];
    for (const groupId of state.groupStack) {
      const group = state.groups.get(groupId);
      segments.push({
        id: groupId,
        name: group?.name ?? 'Unknown',
      });
    }
    return segments;
  },
}));

// ─── Selector helpers (use these with module-level EMPTY to prevent infinite loops)

export { EMPTY_GROUP_STACK, EMPTY_CHILDREN, EMPTY_BREADCRUMB };
