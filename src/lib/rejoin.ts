import { invoke } from '@tauri-apps/api/core';

/**
 * Agents run in the native process and outlive the page. After a display crash
 * (or a reload) the new page finds them here, keeps their panel ids and joins
 * them instead of starting them again. Empty on an ordinary start.
 */
const livePanels = new Set<string>();
const terminals = new Set<string>();
const chats = new Set<string>();
let workspace: string | null = null;

/** Ask once, before anything is restored or started. */
export async function findLivePanels(): Promise<boolean> {
  try {
    const [ids, kept] = await Promise.all([invoke<string[]>('live_panel_ids'), invoke<string | null>('workspace_kept')]);
    workspace = kept || null;
    for (const id of ids ?? []) {
      livePanels.add(id);
      terminals.add(id);
      chats.add(id);
    }
  } catch (error) {
    console.error('Could not look for running panels:', error);
  }
  return livePanels.size > 0;
}

/** The layout of the page this one replaces, newer than the one on disk. */
export const keptWorkspace = () => workspace;

export const isLivePanel = (id: string) => livePanels.has(id);

/** Join this panel's running terminal. False: start one as usual. */
export async function rejoinTerminal(id: string, cols: number, rows: number): Promise<boolean> {
  if (!terminals.delete(id)) return false;
  return await invoke<boolean>('pty_rejoin', { id, cols, rows }) === true;
}

/** What a running Claude chat is doing, or null if there is none to join. */
export async function rejoinChat(id: string) {
  if (!chats.delete(id)) return null;
  return invoke<{ busy: boolean; requests: string[] } | null>('stream_rejoin', { id });
}
