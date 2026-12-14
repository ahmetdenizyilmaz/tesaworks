import { createStore } from 'zustand/vanilla';
import { useLayoutStore } from '../../store/layoutStore';
import { dateRange, defaults, type Aspect, type Language, type Period, type Report, type Section, type Story } from './story';

interface WrappedState {
  lang: Language;
  aspect: Aspect;
  period: Period;
  range: ReturnType<typeof dateRange>;
  advanced: boolean;
  compareTokens: boolean;
  selected: Section[];
  story: Story | null;
  index: number;
  busy: 'scan' | 'html' | 'video' | 'image' | null;
  progress: number;
  error: string;
  saved: string;
  partial: boolean;
}

function createSession() {
  const store = createStore<WrappedState>(() => ({
    lang: 'en', aspect: '16:9', period: '1', range: dateRange(1),
    advanced: false, compareTokens: true, selected: defaults, story: null, index: 0,
    busy: null, progress: 0, error: '', saved: '', partial: false,
  }));
  return {
    store,
    operation: null as AbortController | null,
    lastScan: null as { report: Report; readAt: number } | null,
  };
}

// Folder navigation unmounts the view. Keep the report only in memory for
// the lifetime of its widget, including while it is in a hidden folder.
const sessions = new Map<string, ReturnType<typeof createSession>>();
export function wrappedSession(id: string) {
  let session = sessions.get(id);
  if (!session) {
    session = createSession();
    sessions.set(id, session);
  }
  return session;
}

useLayoutStore.subscribe((next, prev) => {
  if (next.widgetKinds === prev.widgetKinds) return;
  for (const [id, session] of sessions) {
    if (next.widgetKinds[id] === 'wrapped' || prev.widgetKinds[id] !== 'wrapped') continue;
    // Moving between groups removes and restores the kind in one operation.
    queueMicrotask(() => {
      if (useLayoutStore.getState().widgetKinds[id] === 'wrapped' || sessions.get(id) !== session) return;
      sessions.delete(id);
      session.operation?.abort();
    });
  }
});
