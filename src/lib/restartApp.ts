import { invoke } from '@tauri-apps/api/core';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { useInstanceStore } from '../store/instanceStore';
import { hasPanelDraft } from '../hooks/usePanelDraft';
import { panelWorkState } from './panelWorkState';
import { saveNow } from './workspaceSerializer';
import { heldMessages } from './heldMessages';

function names(list: string[]): string {
  return list.length > 3 ? `${list.slice(0, 3).join(', ')} and ${list.length - 3} more` : list.join(', ');
}

/** What a restart would interrupt or lose right now, in words. Null when nothing. */
export function restartWarning(): string | null {
  const panels = [...useInstanceStore.getState().instances.values()];
  const working = panels.filter(p => panelWorkState(p.id).busy).map(p => p.name);
  const drafts = panels.filter(p => hasPanelDraft(p.id)).map(p => p.name);
  const waiting = panels.filter(p => heldMessages(p.id) > 0).map(p => p.name);
  const parts = [
    working.length > 0 && `${working.length === 1 ? 'A panel is' : `${working.length} panels are`} still working and would be stopped: ${names(working)}.`,
    drafts.length > 0 && `Unsent text would be lost in: ${names(drafts)}.`,
    waiting.length > 0 && `Messages from other panels are still waiting, and would be lost, in: ${names(waiting)}.`,
  ].filter(Boolean);
  return parts.length ? parts.join(' ') : null;
}

/** Close the ordinary way (saved sessions, agents stopped) and open again. */
export async function restartApp(): Promise<void> {
  saveNow('restart');
  await invoke('restart_when_closed');
  await getCurrentWindow().close();
}
