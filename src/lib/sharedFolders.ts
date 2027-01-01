import type { GroupState } from '../store/groupStore';

/** A folder on its way to another computer. What is in it says where it belongs. */
export interface SharedFolder { id: string; name: string; color?: string | null; children: string[] }
export interface SharedFolders { order: string[]; folders: SharedFolder[] }

/** The person's own folders, without those of other computers, without small
 * tools, and without folders that hold nothing to share. Separate windows are
 * no folders: what they show stands at the top level. */
export function folderTree(panels: Set<string>, groups: Map<string, GroupState>, root: string[], windows: string[]): SharedFolders {
  const folders: SharedFolder[] = [];
  const seen = new Set<string>();
  const share = (ids: string[]): string[] => ids.filter(id => {
    if (seen.has(id)) return false;
    seen.add(id);
    if (panels.has(id)) return true;
    const group = groups.get(id);
    if (!group || group.remotePeerId) return false;
    const children = share(group.childIds);
    if (children.length) folders.push({ id, name: group.name, color: group.color, children });
    return children.length > 0;
  });
  const order = [...share(root), ...windows.flatMap(id => share(groups.get(id)?.childIds ?? []))];
  return { order, folders };
}

export interface FolderLevel { name: string; color?: string; parent: string | null; children: string[] }

/** What to show of another computer: its top level and each visible folder, by
 * their ids there. Hidden ones leave with everything in them, and so does a
 * folder that shows nothing. No shared panel is ever left out without a word. */
export function visibleFolders(panels: string[], shared: SharedFolders | null | undefined, hidden: (id: string) => boolean) {
  const known = new Set(panels);
  const byId = new Map(shared?.folders.map(folder => [folder.id, folder]));
  const folders = new Map<string, FolderLevel>();
  const placed = new Set<string>();
  const show = (ids: string[], parent: string | null): string[] => ids.filter(id => {
    if (placed.has(id)) return false;
    placed.add(id);
    if (known.has(id)) return !hidden(id);
    const folder = byId.get(id);
    if (!folder) return false;
    const children = show(folder.children, id);
    if (!children.length || hidden(id)) return false;
    folders.set(id, { name: folder.name, color: folder.color ?? undefined, parent, children });
    return true;
  });
  const root = show(shared?.order ?? [], null);
  root.push(...show(panels, null));
  // A hidden folder was left out after the folders in it were noted.
  for (const id of [...folders.keys()]) {
    for (let at: string | null = id; at !== null; at = folders.get(at)?.parent ?? null) {
      if (!folders.has(at)) { folders.delete(id); break; }
    }
  }
  return { root, folders };
}
