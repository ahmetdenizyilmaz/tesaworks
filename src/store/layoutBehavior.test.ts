import { beforeEach, expect, it } from 'vitest';
import { useLayoutStore, validSlotRects } from './layoutStore';
import { removePanelsFromWorkspace, useGroupStore } from './groupStore';
import { usePanelLockStore } from './panelLockStore';
import type { PanelRect } from '../types/session';

const layout = () => useLayoutStore.getState();
const groups = () => useGroupStore.getState();
const enter = (id: string) => { groups().enterGroup(id); groups().commitEnterGroup(); };
const add = (...ids: string[]) => ids.forEach(id => layout().addPanel(id));
/** Move the divider of a two-panel split. */
const split = (width: number) => {
  const [a, b] = layout().layoutConfig!.panelOrder;
  layout().setRawPanelRects(new Map<string, PanelRect>([[a, { x: 0, y: 0, w: width, h: 100 }], [b, { x: width, y: 0, w: 100 - width, h: 100 }]]));
  layout().finishResize('x', [a], [b]);
};

beforeEach(() => {
  layout().restoreLayout([], null, null, null, new Map(), { x: .5, y: .5 }, {}, {}, []);
  groups().restoreGroups(new Map());
  useGroupStore.setState({ groups: new Map(), groupStack: [] });
  usePanelLockStore.setState({ lockedIds: new Set() });
});

it('keeps a resized middle group when jumping from a nested group to the main workspace', () => {
  const outer = groups().createGroup(null), inner = groups().createGroup(outer);
  layout().addPanel(outer, 'group');
  groups().addToGroup(outer, 'a');
  enter(outer); split(33);
  const chosen = new Map(layout().panelRects);
  enter(inner); groups().jumpToLevel(null);
  enter(outer);
  expect(layout().panelRects).toEqual(chosen);
});

it('keeps focus on a visible panel when the requested widget is open in another group', () => {
  const group = groups().createGroup(null);
  layout().addPanel(group, 'group');
  enter(group); const timer = layout().addWidgetPanel('timer');
  groups().exitGroup(); add('a', 'b');
  layout().addWidgetPanel('timer');
  expect(layout().focusedId).toBe('b');
  expect(layout().tabOrder).not.toContain(timer);
});

it('promotes an already open widget to the large slot, also while another panel is maximized', () => {
  add('a', 'b', 'c', 'd', 'e'); const timer = layout().addWidgetPanel('timer');
  layout().setFocused('a'); layout().toggleMaximized('a');
  layout().addWidgetPanel('timer');
  expect(layout().maximizedId).toBe(timer);
  expect(layout().layoutConfig!.panelOrder[0]).toBe(timer);
});

it('keeps the order of the remaining panels when one is closed or added', () => {
  add('a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'); layout().setFocused('d');
  const before = layout().layoutConfig!.panelOrder;
  layout().removePanel('g');
  expect(layout().layoutConfig!.panelOrder).toEqual(before.filter(id => id !== 'g'));
  layout().addPanel('new');
  expect(layout().layoutConfig!.panelOrder).toEqual(['new', ...before.filter(id => id !== 'g')]);
  expect(layout().tabOrder).toEqual(['a', 'b', 'c', 'd', 'e', 'f', 'h', 'new']);
});

it('selects the neighbouring tab when the focused panel is closed', () => {
  add('a', 'b', 'c', 'd', 'e', 'f'); layout().setFocused('e');
  layout().removePanel('e');
  expect(layout().focusedId).toBe('f');
  expect(layout().activeTabId).toBe('f');
  layout().removePanel('f');
  expect(layout().focusedId).toBe('d');
});

it('does not leak root side heights into a group without its own', () => {
  const group = groups().createGroup(null);
  'abcde'.split('').forEach(id => groups().addToGroup(group, id));
  layout().addPanel(group, 'group');
  useLayoutStore.setState({ sidebarSlotFractions: [10, 20, 30, 40] });
  enter(group);
  expect(validSlotRects([...layout().panelRects.values()], 5)).toBe(true);
  expect(layout().sidebarSlotFractions).toEqual([]);
});

it('keeps a group divider when panels move in, move out or close while it is not open', () => {
  const group = groups().createGroup(null);
  'abcde'.split('').forEach(id => groups().addToGroup(group, id));
  layout().addPanel(group, 'group'); add('x', 'y');
  enter(group);
  const main = layout().layoutConfig!.panelOrder[0];
  layout().setRawPanelRects(new Map([...layout().panelRects].map(([id, r]) =>
    [id, id === main ? { ...r, w: 55 } : { ...r, x: 55, w: 45 }])));
  layout().finishResize('x', [main], layout().layoutConfig!.panelOrder.slice(1));
  groups().exitGroup();
  const width = () => { enter(group); const s = layout();
    expect(validSlotRects([...s.panelRects.values()], s.tabOrder.length)).toBe(true);
    expect([...s.layoutConfig!.panelOrder].sort()).toEqual([...s.tabOrder].sort());
    const w = s.panelRects.get(s.layoutConfig!.panelOrder[0])!.w; groups().exitGroup(); return w; };
  expect(width()).toBe(55);
  groups().movePanelToLevel('x', group); expect(width()).toBe(55);
  groups().movePanelToLevel('y', group); removePanelsFromWorkspace(['b']); expect(width()).toBe(55);
  groups().movePanelToLevel('y', null); expect(width()).toBe(55);
});
