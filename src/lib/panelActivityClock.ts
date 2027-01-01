import { useInstanceStore } from '../store/instanceStore';
import { setHeldMessages } from './heldMessages';
import { normalizeHibernation } from './panelHibernationPolicy';

// Monotonic activity counters avoid store updates on every terminal byte.
// Both user input and fresh output invalidate an in-progress idle check.
const revisions = new Map<string, number>();
const focused = new Map<string, Set<string>>();
// How long each panel has rested. Kept out of the store: it changes all the
// time, and every change there saves the workspace and draws the tabs again.
const idle = new Map<string, number>();

/** What the terminal sends by itself (focus, cursor, colour, mode, name and
 * version reports) and mouse movement. Rust has the same list
 * (`terminal_report`, `Typed::note`), and also decides what is unsent text. */
const AUTOMATIC = /^(?:\x1b\[[IO]|\x1b\[[?>]?[\d;]*[Rcnt]|\x1b\[\??\d+;[0-4]\$y|\x1b\]\d+;[^\x07\x1b]*(?:\x07|\x1b\\)|\x1bP[\x20-\x7e]*\x1b\\|\x1b\[<[\d;]+[Mm]|\x1b\[M[^]{3})+$/;
export function noteTerminalInput(id: string, data: string) {
  if (!AUTOMATIC.test(data)) touchPanel(id);
}
export function touchPanel(id: string) {
  revisions.set(id, (revisions.get(id) ?? 0) + 1);
  // A RAM-menu action can run between timer ticks.
  idle.set(id, 0);
}
/** Milliseconds without use. A restored panel goes on from its saved time. */
export function idleTime(id: string): number {
  return idle.get(id) ?? normalizeHibernation(useInstanceStore.getState().instances.get(id)?.hibernation).idleMs;
}
export function setIdleTime(id: string, ms: number) { idle.set(id, ms); }

const SAVE_IDLE_EVERY = 5 * 60_000;
let savedIdle: { at: number; times: Map<string, number> } | undefined;
/** For the saved workspace. Exact time would make every save different. */
export function idleTimeToSave(id: string, exact = false): number {
  const now = performance.now();
  if (exact || !savedIdle || now - savedIdle.at > SAVE_IDLE_EVERY) savedIdle = { at: now, times: new Map(idle) };
  // Used again: never keep the longer time.
  const time = Math.min(savedIdle.times.get(id) ?? Infinity, idleTime(id));
  savedIdle.times.set(id, time);
  return time;
}
export function panelActivityRevision(id: string) { return revisions.get(id) ?? 0; }
export function setPanelViewed(id: string, viewed: boolean, source = 'panel') {
  const sources = focused.get(id) ?? new Set<string>();
  if (viewed && !sources.has(source)) touchPanel(id);
  if (viewed) sources.add(source); else sources.delete(source);
  if (sources.size) focused.set(id, sources); else focused.delete(id);
}
export function isPanelViewed(id: string) { return focused.has(id); }
export function forgetPanelActivity(id: string) { revisions.delete(id); focused.delete(id); idle.delete(id); setHeldMessages(id, 0); }
