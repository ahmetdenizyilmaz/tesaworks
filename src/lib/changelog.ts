import { create } from 'zustand';
import { APP_VERSION } from './buildInfo';
import text from '../../CHANGELOG.md?raw';

export interface Release { version: string; date: string; notes: string[] }

/** `## 1.2.3 - 2027-01-01` headings with `- ` notes; a note may continue on the next line. */
export function parseChangelog(markdown: string): Release[] {
  const releases: Release[] = [];
  for (const line of markdown.split(/\r?\n/)) {
    const heading = /^## (\d+\.\d+\.\d+) - (\d{4}-\d{2}-\d{2})\s*$/.exec(line);
    const notes = releases.at(-1)?.notes;
    if (heading) releases.push({ version: heading[1], date: heading[2], notes: [] });
    else if (notes && line.startsWith('- ')) notes.push(line.slice(2).trim());
    else if (notes?.length && line.trim()) notes[notes.length - 1] += ` ${line.trim()}`;
  }
  return releases;
}

export const RELEASES = parseChangelog(text);

export function compareVersions(a: string, b: string): number {
  const left = a.split('.').map(Number), right = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) if ((left[i] || 0) !== (right[i] || 0)) return (left[i] || 0) - (right[i] || 0);
  return 0;
}

/** What is new for someone who last ran `seen`. */
export function releasesSince(seen: string, releases = RELEASES, current = APP_VERSION): Release[] {
  return releases.filter(r => compareVersions(r.version, seen) > 0 && compareVersions(r.version, current) <= 0);
}

export const CHANGELOG_KEY = 'tessera-changelog';
/** The last release that did not keep track of this. */
const BEFORE_TRACKING = '0.5.2';
interface Saved { seen: string; show: boolean }

/** A new installation has nothing to catch up on. Must run before any store saves its first settings. */
export function readSaved(storage: Pick<Storage, 'getItem'>, current = APP_VERSION): Saved {
  try {
    const saved = JSON.parse(storage.getItem(CHANGELOG_KEY) ?? 'null');
    if (saved && /^\d+\.\d+\.\d+$/.test(saved.seen)) return { seen: saved.seen, show: saved.show !== false };
  } catch { /* unreadable: treat as not tracked yet */ }
  const used = ['tessera-settings', 'tessera-autosave'].some(key => storage.getItem(key) !== null);
  return { seen: used ? BEFORE_TRACKING : current, show: true };
}

interface ChangelogState extends Saved {
  /** Releases to show now, or none. */
  news: Release[];
  setShow: (show: boolean) => void;
  dismiss: (show: boolean) => void;
}

function save(saved: Saved): void {
  try { localStorage.setItem(CHANGELOG_KEY, JSON.stringify(saved)); } catch { /* shown again next time */ }
}

export const useChangelog = create<ChangelogState>((set, get) => {
  const saved: Saved = typeof localStorage === 'undefined' ? { seen: APP_VERSION, show: true } : readSaved(localStorage);
  const news = saved.show ? releasesSince(saved.seen) : [];
  // Nothing to show, or not wanted: this version counts as seen, also after a downgrade.
  if (!news.length) saved.seen = APP_VERSION;
  if (typeof localStorage !== 'undefined') save(saved);
  return {
    ...saved, news,
    setShow: show => { set({ show }); save({ seen: get().seen, show }); },
    dismiss: show => { set({ show, seen: APP_VERSION, news: [] }); save({ seen: APP_VERSION, show }); },
  };
});
