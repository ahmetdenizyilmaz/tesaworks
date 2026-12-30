import { create } from 'zustand';
import { Channel, invoke } from '@tauri-apps/api/core';
import { BUILD_REVISION } from './buildInfo';
import { restartApp, restartWarning } from './restartApp';

const repository = 'ahmetdenizyilmaz/tesaworks';
const api = `https://api.github.com/repos/${repository}`;
export const githubRepository = `https://github.com/${repository}`;
const commitId = /^[0-9a-f]{40}$/;
export const hasBuildRevision = commitId.test(BUILD_REVISION);
export const UPDATE_INTERVAL_MS = 6 * 60 * 60 * 1000;

type MainUpdate =
  | { kind: 'available'; tip: string; commits: number }
  | { kind: 'ready'; tip: string }
  | { kind: 'current' | 'local-ahead' | 'diverged' | 'unknown-build' };

function githubError(response: Response): Error {
  if (response.status === 429 || (response.status === 403 && response.headers.get('x-ratelimit-remaining') === '0')) {
    return new Error('GitHub’s request limit was reached. Try again later.');
  }
  return new Error(`GitHub returned an error (${response.status}). Try again later.`);
}

export async function compareWithMain(revision: string, request = fetch): Promise<MainUpdate> {
  if (!commitId.test(revision)) return { kind: 'unknown-build' };
  const options: RequestInit = { credentials: 'omit', cache: 'no-cache', signal: AbortSignal.timeout(15000) };
  const ref = await request(`${api}/git/ref/heads/main`, options);
  if (!ref.ok) throw githubError(ref);
  const tip = (await ref.json())?.object?.sha;
  if (typeof tip !== 'string' || !commitId.test(tip)) throw new Error('GitHub returned an unreadable main revision.');
  if (tip === revision) return { kind: 'current' };

  // Compare immutable commits. Page two omits file patches, which GitHub
  // includes on the first page even when only the ahead/behind counts are needed.
  const comparison = await request(`${api}/compare/${revision}...${tip}?per_page=1&page=2`, options);
  if (comparison.status === 404) return { kind: 'unknown-build' };
  if (!comparison.ok) throw githubError(comparison);
  const { status, ahead_by: commits } = await comparison.json();
  if (status === 'ahead' && Number.isSafeInteger(commits) && commits > 0) return { kind: 'available', tip, commits };
  if (status === 'behind') return { kind: 'local-ahead' };
  if (status === 'diverged') return { kind: 'diverged' };
  if (status === 'identical') return { kind: 'current' };
  throw new Error('GitHub returned an unreadable comparison.');
}

interface UpdateState {
  result: MainUpdate | null;
  checking: boolean;
  progress: number | null;
  error: string | null;
  /** Why a requested restart waits for a second yes. */
  restartHeld: string | null;
  restarting: boolean;
  check: () => Promise<void>;
  download: (thenRestart?: boolean) => Promise<void>;
  restart: (anyway?: boolean) => Promise<void>;
  cancelRestart: () => void;
}

export const useMainUpdates = create<UpdateState>((set, get) => ({
  result: null, checking: false, progress: null, error: null, restartHeld: null, restarting: false,
  check: async () => {
    if (get().checking || get().progress !== null || get().result?.kind === 'ready') return;
    set({ checking: true, error: null });
    try {
      // A webview reload should keep a verified update visible until the user quits.
      const pending = await invoke<string | null>('pending_app_update').catch(() => null);
      if (pending && commitId.test(pending)) {
        set({ result: { kind: 'ready', tip: pending } });
        return;
      }
      set({ result: await compareWithMain(BUILD_REVISION) });
    } catch (error) {
      const message = error instanceof Error && error.message.startsWith('GitHub')
        ? error.message : 'Could not reach GitHub. Check your connection and try again.';
      set({ error: message });
    } finally {
      set({ checking: false });
    }
  },
  download: async (thenRestart = false) => {
    const { result, checking, progress } = get();
    if (result?.kind !== 'available' || checking || progress !== null) return;
    const tip = result.tip;
    set({ progress: 0, error: null });
    try {
      const channel = new Channel<number>();
      channel.onmessage = percent => {
        if (get().progress !== null) set({ progress: percent });
      };
      await invoke('download_app_update', { tip, progress: channel });
      set({ result: { kind: 'ready', tip }, progress: null });
    } catch (error) {
      set({ progress: null, error: typeof error === 'string' ? error : 'Update failed. Please try again.' });
      return;
    }
    // Agents may have started working while the download ran, so look only now.
    if (thenRestart) await get().restart();
  },
  restart: async (anyway = false) => {
    if (get().restarting || get().progress !== null) return;
    const held = anyway ? null : restartWarning();
    set({ restartHeld: held, error: null });
    if (held) return;
    set({ restarting: true });
    try {
      await restartApp();
    } catch {
      set({ restarting: false, error: 'TesaWorks could not restart itself. Close it and open it again.' });
    }
  },
  cancelRestart: () => set({ restartHeld: null }),
}));

export function updateMessage(result: MainUpdate | null): string {
  switch (result?.kind) {
    case 'available': return `GitHub main is ${result.commits} commit${result.commits === 1 ? '' : 's'} ahead of this build’s revision.`;
    case 'ready': return `Update ${result.tip.slice(0, 7)} is ready. It will open the next time you launch TesaWorks.`;
    case 'current': return 'This build’s revision matches GitHub main.';
    case 'local-ahead': return 'This build’s revision is ahead of GitHub main.';
    case 'diverged': return 'This build and GitHub main have separate changes.';
    case 'unknown-build': return 'This build’s revision could not be compared with GitHub main.';
    default: return 'Compare this build with GitHub main.';
  }
}
