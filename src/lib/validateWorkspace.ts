import type { WorkspaceSnapshotV3, SavedLayout, SerializedGroup } from './workspaceSerializer';

function check(condition: unknown, field: string): asserts condition {
  if (!condition) throw new Error(`Invalid workspace (${field}).`);
}

function object(value: unknown) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function validId(id: unknown): id is string {
  return typeof id === 'string' && !!id.trim() && !(id in Object.prototype);
}

function ids(list: string[], field: string) {
  check(Array.isArray(list) && list.every(validId) && new Set(list).size === list.length, field);
}

function geometry(layout: SavedLayout | SerializedGroup) {
  const rect = (r: { x: number; y: number; w: number; h: number }) =>
    object(r) && [r.x, r.y, r.w, r.h].every(Number.isFinite) && r.w >= 0 && r.h >= 0;
  if (layout.panelRects != null) {
    check(object(layout.panelRects) && Object.values(layout.panelRects).every(rect), 'panel rectangles');
  }
  const config = layout.layoutConfig;
  if (config != null) {
    check(object(config) && ['single', 'split', 'half-stack', 'three-col', 'quarter-fill', 'quarters', 'main', 'grid'].includes(config.type), 'layout type');
    ids(config.panelOrder, 'panel order');
    if (config.slotRects != null) check(Array.isArray(config.slotRects) && config.slotRects.every(rect), 'slot rectangles');
  }
  const fraction = layout.stealFraction;
  if (fraction != null) check(Number.isFinite(fraction) || [fraction.x, fraction.y].every(Number.isFinite), 'divider');
}

// Validate the complete graph before any session teardown or store mutation.
// Legacy snapshots without a layout are supported. Missing plugin manifests
// and stale geometry remain recoverable by the normal restore path.
export function validateWorkspace(raw: unknown) {
  check(object(raw), 'file');
  const snap = raw as WorkspaceSnapshotV3;
  const legacy = (raw as {version?: number}).version === 2;
  check(legacy || snap.version === 3, 'unsupported version');
  check(Array.isArray(snap.instances), 'instances');
  const known = new Set<string>();
  const register = (id: string) => {
    check(validId(id) && !known.has(id), 'missing or duplicate panel ID');
    known.add(id);
  };
  const conversations = new Set<string>();
  for (const instance of snap.instances) {
    check(object(instance) && object(instance.config) && typeof instance.config.cwd === 'string'
      && typeof instance.name === 'string', 'instance');
    register(instance.id);
    for (const value of [instance.claudeSessionId, instance.codexThreadId, instance.opencodeSessionId,
      instance.opencodeDataId, instance.antigravityConversationId, instance.antigravityDataId]) {
      check(value == null || typeof value === 'string', 'session identity');
    }
    const llm = instance.config.llmConfig;
    if (llm != null) {
      check(object(llm) && typeof llm.provider === 'string' && typeof llm.model === 'string', 'API chat');
      const key = instance.llmConversationId ?? instance.id;
      check(validId(key) && !conversations.has(key), 'conversation identity');
      conversations.add(key);
    }
  }
  if (snap.plugins !== undefined) check(Array.isArray(snap.plugins), 'plugins');
  for (const plugin of snap.plugins ?? []) {
    check(object(plugin) && validId(plugin.pluginName), 'plugin');
    register(plugin.id);
  }
  if (snap.windows !== undefined) check(Array.isArray(snap.windows)
    && snap.windows.every(w => object(w) && typeof w.id === 'string' && validId(w.groupId)), 'windows');
  if (snap.groups !== undefined) check(object(snap.groups), 'groups');
  const parent = new Map<string, string | null>();
  const place = (id: string, owner: string | null) => {
    check(!parent.has(id), 'duplicate panel membership');
    parent.set(id, owner);
  };
  if (snap.layout !== undefined) {
    const layout = snap.layout;
    check(object(layout), 'layout');
    ids(layout.tabOrder, 'tabs');
    geometry(layout);
    if (layout.panelTypes != null) check(object(layout.panelTypes) && Object.entries(layout.panelTypes).every(
      ([id, type]) => validId(id) && ['terminal', 'computer', 'llm', 'widget', 'group', 'plugin', 'remote'].includes(type)
    ), 'panel types');
    if (layout.widgetKinds != null) check(object(layout.widgetKinds) && Object.entries(layout.widgetKinds).every(
      ([id, kind]) => validId(id) && typeof kind === 'string'
    ), 'widget kinds');
    for (const id of layout.tabOrder) place(id, null);
  }
  for (const [id, group] of Object.entries(snap.groups ?? {})) {
    register(id);
    check(object(group) && (!group.id || group.id === id) && typeof group.name === 'string', 'group');
    ids(group.childIds, 'group members');
    geometry(group);
    for (const child of group.childIds) place(child, id);
  }
  for (const [id, group] of Object.entries(snap.groups ?? {})) {
    check((group.parentId ?? null) === (parent.get(id) ?? null), 'group parent');
    const path = new Set<string>();
    for (let p: string | null | undefined = id; p; p = parent.get(p)) {
      check(!path.has(p), 'circular group membership');
      path.add(p);
    }
  }
  if (!legacy) {
    for (const id of parent.keys()) {
      const kind = snap.layout?.panelTypes?.[id];
      check(known.has(id) || (kind && ['group', 'plugin', 'remote', 'widget'].includes(kind)), 'unknown panel');
    }
  }
}
