import { expect, it } from 'vitest';
import type { GroupState } from '../store/groupStore';
import { folderTree, visibleFolders, type SharedFolders } from './sharedFolders';

const group = (id: string, childIds: string[], more: Partial<GroupState> = {}): [string, GroupState] => [id, { id, name: `Folder ${id}`,
  parentId: null, childIds, layoutConfig: null, panelRects: new Map(), focusedChildId: null, activeChildId: null, stealFraction: { x: 0.5, y: 0.5 }, ...more }];
const none = () => false;

it('sends the order and only folders that hold something to share', () => {
  const groups = new Map([
    group('work', ['tool', 'p2', 'deep'], { color: '#f00' }), group('deep', ['p3', 'empty']), group('empty', []),
    group('tools', ['tool2']), group('other-pc', ['lan:x:p'], { remotePeerId: 'x' }), group('window', ['p4', 'inside']), group('inside', ['p5']),
  ]);
  const shared = folderTree(new Set(['p1', 'p2', 'p3', 'p4', 'p5']), groups, ['work', 'widget', 'p1', 'tools', 'other-pc'], ['window', 'gone']);
  expect(shared.order).toEqual(['work', 'p1', 'p4', 'inside']);
  expect(Object.fromEntries(shared.folders.map(f => [f.id, [f.name, f.color, f.children]]))).toEqual({
    work: ['Folder work', '#f00', ['p2', 'deep']], deep: ['Folder deep', undefined, ['p3']], inside: ['Folder inside', undefined, ['p5']],
  });
});

const shared: SharedFolders = { order: ['b', 'work', 'a'], folders: [
  { id: 'deep', name: 'Deep', children: ['d'] }, { id: 'work', name: 'Work', color: '#f00', children: ['c', 'deep'] }] };

it('shows the same folders and order there, and a flat list from an older version', () => {
  expect(visibleFolders(['a', 'b'], undefined, none)).toEqual({ root: ['a', 'b'], folders: new Map() });
  const { root, folders } = visibleFolders(['a', 'b', 'c', 'd'], shared, none);
  expect(root).toEqual(['b', 'work', 'a']);
  expect(folders.get('work')).toEqual({ name: 'Work', color: '#f00', parent: null, children: ['c', 'deep'] });
  expect(folders.get('deep')).toMatchObject({ parent: 'work', children: ['d'] });
});

it('never loses a shared panel, and survives a list that makes no sense', () => {
  // Not in any folder, in two at once, in a circle, and an unknown id.
  const odd: SharedFolders = { order: ['x', 'ghost', 'a'], folders: [
    { id: 'x', name: 'X', children: ['y', 'a', 'x'] }, { id: 'y', name: 'Y', children: ['x', 'b'] }] };
  const { root, folders } = visibleFolders(['a', 'b', 'new'], odd, none);
  expect(root).toEqual(['x', 'new']);
  expect(folders.get('x')!.children).toEqual(['y', 'a']);
  expect(folders.get('y')!.children).toEqual(['b']);
});

it('hides a folder with everything in it, and one that shows nothing', () => {
  const all = ['a', 'b', 'c', 'd'];
  expect(visibleFolders(all, shared, id => id === 'work')).toEqual({ root: ['b', 'a'], folders: new Map() });
  const inner = visibleFolders(all, shared, id => id === 'd');
  expect(inner.folders.get('work')!.children).toEqual(['c']);
  expect(inner.folders.has('deep')).toBe(false);
  expect(visibleFolders(all, shared, id => id === 'c' || id === 'd').root).toEqual(['b', 'a']);
});
