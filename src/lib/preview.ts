import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { useGroupStore } from '../store/groupStore';
import { inBackground } from '../store/layoutStore';
import { usePluginStore } from '../store/pluginStore';
import { usePreviewStore, type PreviewOffer } from '../store/previewStore';
import { useSettingsStore } from '../store/settingsStore';
import { useWorkspaceWindowStore } from '../store/workspaceWindowStore';
import { browserCommand } from './browserPanels';
import { goToPanel } from './goToPanel';
import { createPluginPanel } from './newSessionActions';
import { detachedViews, panelWorkspace } from './workspaceWindows';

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

/** The separate window with this panel or this page. Nothing: the main window. */
function windowFor(from?: string | Document) {
  return typeof from === 'string' ? panelWorkspace(from)
    : from && useWorkspaceWindowStore.getState().windows.find(w => detachedViews.get(w.id)?.document === from);
}

/** Show a file or address. Each window uses one Preview panel again and again; a
 *  kept one stays as it is. False when the user removed the Preview app. */
export function openPreview(target: string, { focus = true, from }: { focus?: boolean; from?: string | Document } = {}): boolean {
  const { instances, removedPlugins } = usePluginStore.getState();
  if (removedPlugins.has(PREVIEW_APP)) return false;
  const place = windowFor(from);
  const previews = [...instances.values()].filter(p => p.pluginName === PREVIEW_APP && panelWorkspace(p.id)?.id === place?.id);
  const reuse = previews.find(p => p.browserUrl === target) ?? previews.find(p => !p.kept);
  if (reuse) {
    usePreviewStore.getState().request(reuse.id, target);
    if (focus) goToPanel(reuse.id);
    return true;
  }
  const known = new Set(instances.keys());
  const folder = place && (detachedViews.get(place.id)?.document.documentElement.dataset.workspaceGroup ?? place.groupId);
  const selected = folder && useGroupStore.getState().groups.get(folder)?.activeChildId;
  const create = () => createPluginPanel(PREVIEW_APP, folder);
  // Nobody asked for it just now: leave the keyboard where it is.
  if (focus) create(); else inBackground(create);
  if (!focus && folder && selected) useGroupStore.getState().setGroupActiveChild(folder, selected);
  const made = [...usePluginStore.getState().instances.keys()].find(id => !known.has(id));
  // No room for another panel: the limit has already been explained.
  if (!made) return true;
  usePreviewStore.getState().request(made, target);
  return true;
}

// Native views outlive their React panel, for example while another group is
// shown. Coming back must not load the page again and lose a video's position.
const shown = new Map<string, number>();
// Where each page is now. What is saved with the workspace leaves out the part
// after "?", so Retry and Undo would end up somewhere else.
const places = new Map<string, string>();
export const previewIsAt = (id: string, address: string) => { places.set(id, address); };

/** Brings the native view up to date. True when it loaded something. */
export async function showRequested(id: string, force = false): Promise<boolean> {
  const { requests, projects } = usePreviewStore.getState();
  const number = requests[id]?.number ?? 0, done = shown.get(id) === number;
  // A request counts once. After that, the page may have gone somewhere else.
  const target = (done ? undefined : requests[id]?.target) ?? places.get(id)
    ?? usePluginStore.getState().instances.get(id)?.browserUrl ?? requests[id]?.target;
  if (!target || (!force && done)) return false;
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
  const closed = [...previous.instances.keys()].filter(id => !state.instances.has(id));
  for (const id of closed) shown.delete(id);
  if (closed.length) usePreviewStore.getState().forget(closed);
});

/** Cards from agents, and the setting that allows them. */
export function watchPreviews(): () => void {
  const tell = (mode: string) => void invoke('preview_agents', { mode }).catch(console.error);
  tell(useSettingsStore.getState().settings.agentPreviews);
  const settings = useSettingsStore.subscribe((state, previous) => {
    if (state.settings.agentPreviews !== previous.settings.agentPreviews) tell(state.settings.agentPreviews);
  });
  const offers = listen<PreviewOffer & { panel: string; open: boolean }>('preview-offer', ({ payload: { panel, open, ...offer } }) => {
    if (!open || !openPreview(offer.target, { focus: false, from: panel })) usePreviewStore.getState().offer(panel, offer);
  });
  return () => { settings(); void offers.then(stop => stop()); };
}
