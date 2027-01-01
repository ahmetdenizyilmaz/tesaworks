import { useCallback, useEffect, useState } from 'react';
import { readClaudeMd, saveClaudeMd, type ClaudeMdFile, type ClaudeMdKind } from '../lib/claudeMd';

interface Editing { file: ClaudeMdFile | null; text: string; error: string | null; loading: boolean; broken: boolean }
const EMPTY: Editing = { file: null, text: '', error: null, loading: true, broken: false };

/** Both CLAUDE.md files of a folder, being edited. `open` false keeps nothing. */
export function useClaudeMd(cwd: string | undefined, open = true) {
  const [files, setFiles] = useState<Record<ClaudeMdKind, Editing>>({ project: EMPTY, user: EMPTY });
  const [saving, setSaving] = useState(false);
  const change = useCallback((kind: ClaudeMdKind, next: Partial<Editing>) =>
    setFiles(all => ({ ...all, [kind]: { ...all[kind], ...next } })), []);

  useEffect(() => {
    if (!open) return;
    let active = true;
    setFiles({ project: EMPTY, user: EMPTY });
    for (const kind of ['project', 'user'] as const) {
      readClaudeMd(kind, cwd).then(
        file => { if (active) change(kind, { file, text: file?.saved ?? '', loading: false }); },
        // Never offer an empty editor for a file that exists: saving would empty it.
        error => { if (active) change(kind, { error: `Could not open the file: ${String(error)}`, loading: false, broken: true }); },
      );
    }
    return () => { active = false; };
  }, [cwd, open, change]);

  const isDirty = (kind: ClaudeMdKind) => !!files[kind].file && files[kind].text !== (files[kind].file!.saved ?? '');
  const save = async (kind: ClaudeMdKind) => {
    const { file, text } = files[kind];
    if (!file || saving || !isDirty(kind)) return;
    setSaving(true);
    try {
      const result = await saveClaudeMd(file, text);
      change(kind, { file: result.file, error: result.changed ? 'The file was changed by something else meanwhile. Save again to replace it with this text.' : null });
    } catch (error) {
      change(kind, { error: `Could not save: ${String(error)}` });
    } finally { setSaving(false); }
  };
  return { files, saving, isDirty, save, edit: (kind: ClaudeMdKind, text: string) => change(kind, { text }) };
}
