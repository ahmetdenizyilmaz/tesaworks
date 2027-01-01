import { useCallback, useRef, type SetStateAction } from 'react';
import { create } from 'zustand';
import { useInstanceStore } from '../store/instanceStore';

// Group navigation unmounts composers. Keep drafts in memory until the panel
// really closes; do not save potentially sensitive unsent content to disk.
const useDrafts = create<{ panels: Record<string, Record<string, unknown>> }>(() => ({ panels: {} }));
export function hasPanelDraft(id: string): boolean {
  return Object.values(useDrafts.getState().panels[id] ?? {}).some(value =>
    value === true || (typeof value === 'string' ? value.trim().length > 0 : Array.isArray(value) && value.length > 0));
}
export function panelDraft<T>(id: string, field: string): T | undefined {
  return useDrafts.getState().panels[id]?.[field] as T | undefined;
}
/** Only for panels that exist: a closed one must not keep text in memory. */
export function setPanelDraft<T>(id: string, field: string, value: T) {
  if (!useInstanceStore.getState().instances.has(id)) return;
  useDrafts.setState(state => ({ panels: { ...state.panels, [id]: { ...state.panels[id], [field]: value } } }));
}
useInstanceStore.subscribe((state, previous) => {
  if (state.instances === previous.instances) return;
  const panels = useDrafts.getState().panels;
  if (Object.keys(panels).some(id => !state.instances.has(id))) {
    useDrafts.setState({ panels: Object.fromEntries(Object.entries(panels).filter(([id]) => state.instances.has(id))) });
  }
});

export function usePanelDraft<T>(instanceId: string, field: string, initial: T) {
  const fallback = useRef(initial);
  const value = useDrafts(s => (s.panels[instanceId]?.[field] ?? fallback.current) as T);
  const setValue = useCallback((update: SetStateAction<T>) => {
    const old = panelDraft<T>(instanceId, field) ?? fallback.current;
    setPanelDraft(instanceId, field, typeof update === 'function' ? (update as (value: T) => T)(old) : update);
  }, [instanceId, field]);
  return [value, setValue] as const;
}
