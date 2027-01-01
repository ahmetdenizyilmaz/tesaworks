import { create } from 'zustand';
import { persist } from 'zustand/middleware';

/** What an agent would like to show, as a card in its own panel. */
export interface PreviewOffer { target: string; name: string; title: string }

interface PreviewState {
  /** What each Preview panel should show next. A new number opens it, also when it is the same file. */
  requests: Record<string, { target: string; number: number }>;
  offers: Record<string, PreviewOffer>;
  /** Saved: projects whose pages may use files outside their own folder. */
  projects: string[];
  /** Saved: show the new version when a file of the page is saved. */
  autoReload: boolean;
  request: (panelId: string, target: string) => void;
  offer: (panelId: string, offer: PreviewOffer | null) => void;
  allowProject: (folder: string) => void;
  setAutoReload: (on: boolean) => void;
}

export const usePreviewStore = create<PreviewState>()(persist(set => ({
  requests: {},
  offers: {},
  projects: [],
  autoReload: true,
  request: (panelId, target) => set(s => ({ requests: { ...s.requests, [panelId]: { target, number: (s.requests[panelId]?.number ?? 0) + 1 } } })),
  offer: (panelId, offer) => set(s => {
    const offers = { ...s.offers };
    if (offer) offers[panelId] = offer; else delete offers[panelId];
    return { offers };
  }),
  allowProject: folder => set(s => ({ projects: [folder, ...s.projects.filter(p => p !== folder)].slice(0, 50) })),
  setAutoReload: autoReload => set({ autoReload }),
}), { name: 'tessera-preview', partialize: s => ({ projects: s.projects, autoReload: s.autoReload }) }));
