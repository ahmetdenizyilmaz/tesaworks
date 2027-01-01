import { create } from 'zustand';
import { recentPanelKey, type ClosedPanel, type RecentPanel, type RememberedPanel } from '../types/panelHistory';

export const RECENT_PANELS_KEY = 'tessera-recent-panels';
export const RECENT_PANEL_LIMIT = 50;

function load(): RecentPanel[] {
  try {
    const value = JSON.parse(localStorage.getItem(RECENT_PANELS_KEY) ?? 'null');
    return value?.version === 1 && Array.isArray(value.entries)
      ? value.entries.filter((entry: RecentPanel) => typeof entry?.key === 'string' &&
        Number.isFinite(entry.lastUsed) && typeof entry.saved?.panel?.id === 'string' &&
        typeof entry.saved.panel.name === 'string').slice(0, RECENT_PANEL_LIMIT) : [];
  } catch { return []; }
}

/** Shares its space with the saved workspace, which must always fit. */
const MAX_STORED_CHARS = 1_000_000;
let stored = '';
function save(entries: RecentPanel[]) {
  if (typeof localStorage === 'undefined') return;
  // History must never prevent a panel closing if storage is full. Retain the
  // newest entries that fit; the full bounded list stays available in memory.
  const fitting: string[] = [];
  let length = 0;
  for (const entry of entries) {
    const text = JSON.stringify(entry);
    if (length + text.length > MAX_STORED_CHARS) break;
    fitting.push(text); length += text.length;
  }
  for (let count = fitting.length; count > 0; count = Math.floor(count / 2)) {
    const text = `{"version":1,"entries":[${fitting.slice(0, count).join(',')}]}`;
    if (text === stored) return;
    try { localStorage.setItem(RECENT_PANELS_KEY, text); stored = text; return; }
    catch { /* retry with less old history */ }
  }
}

export const useRecentPanelStore = create<{
  entries: RecentPanel[];
  remember: (saved: ClosedPanel, touch?: boolean) => void;
  /** Several at once, with a single write. */
  rememberAll: (panels: { saved: ClosedPanel; touch: boolean }[]) => void;
  remap: (idMap: Map<string, string>) => void;
}>((set, get) => ({
  entries: load(),
  remap: idMap => {
    const id = (value: string) => idMap.get(value) ?? value;
    const geometry = <T extends { tabOrder: string[]; focusedId: string | null; layoutConfig: import('../types/session').LayoutConfig | null;
      panelRects: Record<string, import('../types/session').PanelRect> }>(value: T): T => ({ ...value,
      tabOrder: value.tabOrder.map(id), focusedId: value.focusedId ? id(value.focusedId) : null,
      layoutConfig: value.layoutConfig ? { ...value.layoutConfig, panelOrder: value.layoutConfig.panelOrder.map(id) } : null,
      panelRects: Object.fromEntries(Object.entries(value.panelRects).map(([key, rect]) => [id(key), rect])),
    });
    const panel = (value: RememberedPanel): RememberedPanel => ({ ...value, id: id(value.id),
      instance: value.instance ? { ...value.instance, id: id(value.instance.id) } : undefined,
      children: value.children?.map(panel),
      group: value.group ? { ...value.group, childIds: value.group.childIds.map(id),
        focusedChildId: value.group.focusedChildId ? id(value.group.focusedChildId) : null,
        activeChildId: value.group.activeChildId ? id(value.group.activeChildId) : null,
        layoutConfig: value.group.layoutConfig ? { ...value.group.layoutConfig, panelOrder: value.group.layoutConfig.panelOrder.map(id) } : null,
        panelRects: Object.fromEntries(Object.entries(value.group.panelRects).map(([key, rect]) => [id(key), rect])),
      } : undefined,
    });
    const entries = get().entries.map(entry => {
      const saved = { ...entry.saved, panel: panel(entry.saved.panel),
        geometry: entry.saved.geometry ? geometry(entry.saved.geometry) : null,
        shortcuts: Object.fromEntries(Object.entries(entry.saved.shortcuts).map(([key, value]) => [key, id(value)])),
      };
      return { ...entry, saved, key: recentPanelKey(saved.panel) };
    });
    set({ entries }); save(entries);
  },
  remember: (saved, touch = true) => get().rememberAll([{ saved, touch }]),
  rememberAll: panels => {
    let entries = get().entries;
    for (const { saved, touch } of panels) {
      const key = recentPanelKey(saved.panel);
      const previous = entries.find(entry => entry.key === key || entry.saved.panel.id === saved.panel.id);
      const next = { key, lastUsed: touch ? Date.now() : previous?.lastUsed ?? Date.now(), saved };
      entries = [next, ...entries.filter(entry => entry !== previous && entry.key !== key)];
    }
    entries = [...entries].sort((a, b) => b.lastUsed - a.lastUsed).slice(0, RECENT_PANEL_LIMIT);
    set({ entries });
    save(entries);
  },
}));
