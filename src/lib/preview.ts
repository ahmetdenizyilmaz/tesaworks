import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { useLayoutStore } from '../store/layoutStore';
import { usePluginStore } from '../store/pluginStore';
import { usePreviewStore, type PreviewOffer } from '../store/previewStore';
import { useSettingsStore } from '../store/settingsStore';
import { browserCommand } from './browserPanels';
import { goToPanel } from './goToPanel';
import { createPluginPanel } from './newSessionActions';

export const PREVIEW_APP = 'preview';

export interface PreviewStatus {
  address: string;
  title: string;
  kind: 'web' | 'html' | 'image' | 'video' | 'audio' | 'pdf' | 'text';
  canBack: boolean;
  canForward: boolean;
  zoom: number;
  missing: number;
  project: string | null;
  shallow: boolean;
  opens: boolean;
  changed: boolean;
  saved: string;
}

/** Show a file or address. One Preview panel is used again and again; a kept one
 *  stays as it is. False when the user removed the Preview app. */
export function openPreview(target: string, { focus = true } = {}): boolean {
  const { instances, removedPlugins } = usePluginStore.getState();
  if (removedPlugins.has(PREVIEW_APP)) return false;
  const previews = [...instances.values()].filter(p => p.pluginName === PREVIEW_APP);
  const reuse = previews.find(p => p.browserUrl === target) ?? previews.find(p => !p.kept);
  if (reuse) {
    usePreviewStore.getState().request(reuse.id, target);
    if (focus) goToPanel(reuse.id);
    return true;
  }
  const before = useLayoutStore.getState().focusedId, known = new Set(instances.keys());
  createPluginPanel(PREVIEW_APP);
  const made = [...usePluginStore.getState().instances.keys()].find(id => !known.has(id));
  // No room for another panel: the limit has already been explained.
  if (!made) return true;
  usePreviewStore.getState().request(made, target);
  // Nobody asked for it just now: leave the keyboard where it is.
  if (!focus && before) useLayoutStore.getState().setFocused(before);
  return true;
}

// Native views outlive their React panel, for example while another group is
// shown. Coming back must not load the page again and lose a video's position.
const shown = new Map<string, number>();

/** Brings the native view up to date. True when it loaded something. */
export async function showRequested(id: string, force = false): Promise<boolean> {
  const { requests, projects } = usePreviewStore.getState();
  const target = requests[id]?.target ?? usePluginStore.getState().instances.get(id)?.browserUrl;
  const number = requests[id]?.number ?? 0;
  if (!target || (!force && shown.get(id) === number)) return false;
  await openIn(id, target, projects.some(p => inside(target, p)));
  shown.set(id, number);
  return true;
}

export async function openIn(id: string, target: string, wholeProject = false): Promise<void> {
  await browserCommand(id, 'preview_open', { target, wholeProject });
}

export function inside(file: string, folder: string): boolean {
  const clean = (path: string) => path.replaceAll('/', '\\').replace(/\\+$/, '').toLowerCase();
  return clean(file).startsWith(`${clean(folder)}\\`);
}

usePluginStore.subscribe((state, previous) => {
  if (state.instances === previous.instances) return;
  for (const id of previous.instances.keys()) if (!state.instances.has(id)) shown.delete(id);
});

/** Cards from agents, and the setting that allows them. */
export function watchPreviews(): () => void {
  const tell = (mode: string) => void invoke('preview_agents', { mode }).catch(console.error);
  tell(useSettingsStore.getState().settings.agentPreviews);
  const settings = useSettingsStore.subscribe((state, previous) => {
    if (state.settings.agentPreviews !== previous.settings.agentPreviews) tell(state.settings.agentPreviews);
  });
  const offers = listen<PreviewOffer & { panel: string; open: boolean }>('preview-offer', ({ payload: { panel, open, ...offer } }) => {
    if (!open || !openPreview(offer.target, { focus: false })) usePreviewStore.getState().offer(panel, offer);
  });
  return () => { settings(); void offers.then(stop => stop()); };
}
