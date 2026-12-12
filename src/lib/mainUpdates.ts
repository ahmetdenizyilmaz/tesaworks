import { create } from 'zustand';
import { BUILD_REVISION } from './buildInfo';

const repository = 'ahmetdenizyilmaz/tesaworks';
const api = `https://api.github.com/repos/${repository}`;
export const githubRepository = `https://github.com/${repository}`;
const commitId = /^[0-9a-f]{40}$/;
export const hasBuildRevision = commitId.test(BUILD_REVISION);
export const UPDATE_INTERVAL_MS = 6 * 60 * 60 * 1000;

type MainUpdate =
  | { kind: 'available'; tip: string; commits: number }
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
  error: string | null;
  check: () => Promise<void>;
}

export const useMainUpdates = create<UpdateState>((set, get) => ({
  result: null, checking: false, error: null,
  check: async () => {
    if (get().checking) return;
    set({ checking: true, error: null });
    try {
      set({ result: await compareWithMain(BUILD_REVISION) });
    } catch (error) {
      const message = error instanceof Error && error.message.startsWith('GitHub')
        ? error.message : 'Could not reach GitHub. Check your connection and try again.';
      set({ error: message });
    } finally {
      set({ checking: false });
    }
  },
}));

export function updateMessage(result: MainUpdate | null): string {
  switch (result?.kind) {
    case 'available': return `GitHub main is ${result.commits} commit${result.commits === 1 ? '' : 's'} ahead of this build’s revision.`;
    case 'current': return 'This build’s revision matches GitHub main.';
    case 'local-ahead': return 'This build’s revision is ahead of GitHub main.';
    case 'diverged': return 'This build and GitHub main have separate changes.';
    case 'unknown-build': return 'This build’s revision could not be compared with GitHub main.';
    default: return 'Compare this build with GitHub main.';
  }
}
