import { beforeEach, expect, it } from 'vitest';
import { detectPanelDrop, useLayoutStore } from './layoutStore';
import { useGroupStore } from './groupStore';
import { usePanelLockStore } from './panelLockStore';
import { movePanelToWindow } from '../lib/workspaceWindows';

const layout = () => useLayoutStore.getState();
const open = (count: number) => 'abcdefgh'.slice(0, count).split('').forEach(id => layout().addPanel(id));
beforeEach(() => {
  useLayoutStore.setState(useLayoutStore.getInitialState(), true);
  useGroupStore.setState({ groups: new Map(), groupStack: [] });
  usePanelLockStore.setState({ lockedIds: new Set() });
});

it.each([2, 3, 4, 5, 6, 8])('never moves a panel when its tab moves, also after opening and closing another (%i panels)', count => {
  open(count); layout().setFocused('b');
  const before = new Map(layout().panelRects);
  layout().moveTab(0, count - 1); layout().moveTab(1, 0);
  expect(layout().panelRects).toEqual(before);
  const placed = layout().layoutConfig!.panelOrder;
  layout().addPanel('new');
  expect(layout().layoutConfig!.panelOrder.filter(id => id !== 'new' && id !== 'b')).toEqual(placed.filter(id => id !== 'b'));
  // From five panels up, selecting a panel moves it to the main slot by design.
  if (count > 4) layout().setFocused('b');
  layout().removePanel('new');
  expect(layout().layoutConfig!.panelOrder).toEqual(placed);
});

it.each([5, 6, 9])('leaves every panel and divider alone when the main panel is dropped where it already is (%i panels)', count => {
  'abcdefghi'.slice(0, count).split('').forEach(id => layout().addPanel(id));
  layout().setFocused('c'); layout().setFocused('b');
  const [main, first, second] = layout().layoutConfig!.panelOrder;
  // Uneven side stack, as left by dragging one divider.
  const rects = new Map(layout().panelRects), one = rects.get(first)!, two = rects.get(second)!;
  rects.set(first, { ...one, h: one.h + 7 }); rects.set(second, { ...two, y: two.y + 7, h: two.h - 7 });
  layout().setRawPanelRects(rects); layout().finishResize('y', [first], [second]);
  const before = new Map(layout().panelRects);
  layout().applySnap(main, 'left');
  expect(layout().panelRects).toEqual(before);
});

it('cancels a small panel let go over itself, but still lets a large one choose a side', () => {
  open(6); layout().setFocused('a');
  const { layoutConfig, panelRects } = layout();
  const small = layoutConfig!.panelOrder[2], r = panelRects.get(small)!;
  const at = (id: string, x: number, y: number) => detectPanelDrop(x * 10, y * 10, 1000, 1000, id, layoutConfig, panelRects);
  expect(at(small, r.x + r.w / 2, r.y + r.h / 2)).toBeNull();
  expect(at(small, 5, 40)).toBe('left');
  expect(at('a', 40, 3)).toBe('top');
  expect(at('a', 101, 40)).toBeNull();
});

it('swaps with the panel actually under the pointer when four panels have different sizes', () => {
  open(4); layout().setFocused('a');
  const { layoutConfig, panelRects } = layout();
  // Past the middle of the workspace, yet visibly inside the enlarged panel a.
  expect(panelRects.get('a')).toMatchObject({ x: 0, y: 0, w: 75, h: 75 });
  const zone = detectPanelDrop(650, 650, 1000, 1000, 'd', layoutConfig, panelRects)!;
  expect(zone).toBe('top-left');
  layout().applySnap('d', zone);
  expect(layout().layoutConfig!.panelOrder).toEqual(['d', 'b', 'c', 'a']);
});

it('keeps a window layout when a panel is dropped at a tab position in it', () => {
  const group = useGroupStore.getState().createGroup(null, 'Window');
  'abcde'.split('').forEach(id => useGroupStore.getState().addToGroup(group, id));
  layout().addPanel(group, 'group'); layout().addPanel('x');
  const config = { type: 'main' as const, direction: 'right' as const, mainWidthPercent: 55, panelOrder: ['c', 'e', 'a', 'b', 'd'] };
  useGroupStore.getState().setGroupLayoutConfig(group, config);
  movePanelToWindow('x', null, { groupId: group, index: 1 });
  const saved = useGroupStore.getState().groups.get(group)!;
  expect(saved.childIds).toEqual(['a', 'x', 'b', 'c', 'd', 'e']);
  expect(saved.layoutConfig).toMatchObject(config);
});

it('changes a folder color and ignores a folder that no longer exists', () => {
  const id = useGroupStore.getState().createGroup(null, 'Work');
  useGroupStore.getState().setGroupColor(id, '#ff6b6b');
  expect(useGroupStore.getState().groups.get(id)).toMatchObject({ name: 'Work', color: '#ff6b6b' });
  useGroupStore.getState().setGroupColor('gone', '#ff6b6b');
  expect(useGroupStore.getState().groups.size).toBe(1);
});
