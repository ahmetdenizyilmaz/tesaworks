import { invoke } from '@tauri-apps/api/core';

/**
 * A terminal that nobody sees gets its output in larger, rarer pieces. Nothing
 * is lost: its parser stays up to date, only its redraws are saved.
 */
const views = new Map<string, Set<object>>();
const watched = new Set<string>();
/** What the native side was told last. A new terminal starts out as shown. */
const slow = new Set<string>();

function apply(id: string) {
  const hidden = !views.get(id)?.size && !watched.has(id);
  if (hidden === slow.has(id)) return;
  if (hidden) slow.add(id); else slow.delete(id);
  void Promise.resolve(invoke('pty_hidden', { id, hidden })).catch(() => {});
}
/** The same panel can be shown twice for a moment, such as while it moves. */
export function setTerminalShown(id: string, view: object, shown: boolean) {
  const shownIn = views.get(id) ?? new Set();
  if (shown) shownIn.add(view); else shownIn.delete(view);
  if (shownIn.size) views.set(id, shownIn); else views.delete(id);
  apply(id);
}
/** Another computer looks at it. */
export function setTerminalWatched(id: string, on: boolean) {
  if (on) watched.add(id); else watched.delete(id);
  apply(id);
}
export function terminalStarted(id: string) { slow.delete(id); apply(id); }
export function forgetTerminalPace(id: string) { views.delete(id); watched.delete(id); slow.delete(id); }
