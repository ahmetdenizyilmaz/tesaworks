import { homeDir, join } from '@tauri-apps/api/path';
import { exists, mkdir, readTextFile, writeTextFile } from '@tauri-apps/plugin-fs';

export type ClaudeMdKind = 'project' | 'user';

export interface ClaudeMdFile {
  path: string;
  /** As it is on disk; null when there is no file yet. */
  saved: string | null;
}

/** Where Claude Code looks: the user file for every project, and the project's own. */
export async function claudeMdPath(kind: ClaudeMdKind, cwd?: string): Promise<string | null> {
  if (kind === 'user') return join(await homeDir(), '.claude', 'CLAUDE.md');
  if (!cwd || cwd === '.') return null;
  const [main, inner] = [await join(cwd, 'CLAUDE.md'), await join(cwd, '.claude', 'CLAUDE.md')];
  return !await exists(main) && await exists(inner) ? inner : main;
}

/** Null without a project folder. Throws when a file is there but cannot be read. */
export async function readClaudeMd(kind: ClaudeMdKind, cwd?: string): Promise<ClaudeMdFile | null> {
  const path = await claudeMdPath(kind, cwd);
  return path ? { path, saved: await exists(path) ? await readTextFile(path) : null } : null;
}

/** An agent may have written the file since it was opened: then nothing is
 *  saved and the result holds what is there now. */
export async function saveClaudeMd(file: ClaudeMdFile, content: string): Promise<{ file: ClaudeMdFile; changed: boolean }> {
  const now = await exists(file.path) ? await readTextFile(file.path) : null;
  if (now !== file.saved) return { file: { ...file, saved: now }, changed: true };
  const folder = file.path.replace(/[\\/][^\\/]+$/, '');
  if (!await exists(folder)) await mkdir(folder, { recursive: true });
  await writeTextFile(file.path, content);
  return { file: { ...file, saved: content }, changed: false };
}
