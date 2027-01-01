import { beforeEach, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { openPreview, previewIsAt, showRequested } from './preview';
import { registerBuiltins } from './builtinPlugins';
import { detachedViews } from './workspaceWindows';
import { serializeWorkspace, deserializeWorkspace } from './workspaceSerializer';
import { useGroupStore } from '../store/groupStore';
import { useLayoutStore } from '../store/layoutStore';
import { usePluginStore } from '../store/pluginStore';
import { usePreviewStore } from '../store/previewStore';
import { useWorkspaceWindowStore } from '../store/workspaceWindowStore';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => undefined) }));
vi.mock('./goToPanel', () => ({ goToPanel: vi.fn(() => true) }));

const previews = () => [...usePluginStore.getState().instances.values()].filter(p => p.pluginName === 'preview');
const opened = () => vi.mocked(invoke).mock.calls.filter(([command]) => command === 'preview_open').map(([, args]) => (args as { target: string }).target);
const place = (id: string) => [...useGroupStore.getState().groups.values()].find(g => g.childIds.includes(id))?.id ?? null;

beforeEach(() => {
  vi.clearAllMocks();
  detachedViews.clear();
  usePluginStore.setState({ instances: new Map() });
  useLayoutStore.setState(useLayoutStore.getInitialState(), true);
  useGroupStore.setState(useGroupStore.getInitialState(), true);
  useWorkspaceWindowStore.setState({ windows: [] });
  usePreviewStore.setState({ requests: {}, offers: {}, widths: {}, projects: [] });
  registerBuiltins();
});

/** A separate window showing one folder, with the page people click in. */
function separateWindow() {
  const groupId = useGroupStore.getState().createGroup(null, 'Window');
  useGroupStore.getState().addToGroup(groupId, 'agent');
  useGroupStore.getState().setGroupActiveChild(groupId, 'agent');
  useWorkspaceWindowStore.setState({ windows: [{ id: 'w1', groupId }] as never });
  const page = { documentElement: { dataset: { workspaceGroup: groupId } } } as unknown as Document;
  detachedViews.set('w1', { closed: false, document: page } as unknown as Window);
  return { groupId, page };
}

it('opens in the window where somebody clicked, and uses one panel in each window', () => {
  const { groupId, page } = separateWindow();
  useLayoutStore.getState().addPanel('main-panel');
  openPreview('C:/a.html');
  const [main] = previews();
  expect(place(main.id)).toBe(null);
  openPreview('C:/b.html', { from: page });
  const other = previews().find(p => p.id !== main.id)!;
  expect(place(other.id)).toBe(groupId);
  expect(usePreviewStore.getState().requests[main.id].target).toBe('C:/a.html');
  openPreview('C:/c.html', { from: page });
  openPreview('C:/d.html');
  expect(previews()).toHaveLength(2);
  expect(usePreviewStore.getState().requests[other.id].target).toBe('C:/c.html');
  expect(usePreviewStore.getState().requests[main.id].target).toBe('C:/d.html');
});

it('shows what an agent made next to that agent, without taking the focus or the large view', () => {
  const { groupId } = separateWindow();
  openPreview('C:/a.html', { focus: false, from: 'agent' });
  expect(place(previews()[0].id)).toBe(groupId);
  expect(useGroupStore.getState().groups.get(groupId)!.activeChildId).toBe('agent');
  useLayoutStore.getState().addPanel('mine');
  useLayoutStore.getState().toggleMaximized('mine');
  openPreview('C:/a.html', { focus: false });
  expect(previews()).toHaveLength(2);
  expect(useLayoutStore.getState()).toMatchObject({ focusedId: 'mine', maximizedId: 'mine' });
});

it('returns to the last page on Retry and after closing and Undo, with the whole address', async () => {
  openPreview('https://example.com/');
  const { id } = previews()[0];
  expect(await showRequested(id)).toBe(true);
  // The person followed a link. Only the part without "?" is saved.
  previewIsAt(id, 'https://example.com/watch?v=1');
  usePluginStore.getState().setBrowserUrl(id, 'https://example.com/watch');
  expect(await showRequested(id)).toBe(false);
  await showRequested(id, true);
  const instance = previews()[0];
  usePreviewStore.getState().setWidth(id, 'phone');
  usePluginStore.getState().destroyInstance(id);
  expect(usePreviewStore.getState()).toMatchObject({ requests: {}, widths: {} });
  usePluginStore.setState({ instances: new Map([[id, instance]]) });
  await showRequested(id);
  usePreviewStore.getState().request(id, 'C:/next.html');
  await showRequested(id);
  expect(opened()).toEqual(['https://example.com/', 'https://example.com/watch?v=1', 'https://example.com/watch?v=1', 'C:/next.html']);
});

it('tries the same address again when it could not be opened', async () => {
  openPreview('C:/gone.html');
  const { id } = previews()[0];
  previewIsAt(id, 'C:/before.html');
  vi.mocked(invoke).mockRejectedValueOnce(new Error('not found'));
  await expect(showRequested(id)).rejects.toThrow('not found');
  await showRequested(id, true);
  expect(opened()).toEqual(['C:/gone.html', 'C:/gone.html']);
});

it('keeps the name somebody gave a tab, also after a restart', () => {
  openPreview('C:/a.html');
  const { id } = previews()[0];
  usePluginStore.getState().setInstanceTitle(id, 'Page title');
  expect(previews()[0].title).toBe('Page title');
  usePluginStore.getState().renameInstance(id, 'My report');
  usePluginStore.getState().setInstanceTitle(id, 'Another page');
  expect(previews()[0].title).toBe('My report');
  const saved = JSON.parse(JSON.stringify(serializeWorkspace()));
  usePluginStore.setState({ instances: new Map() });
  deserializeWorkspace(saved);
  usePluginStore.getState().setInstanceTitle(previews()[0].id, 'Another page');
  expect(previews()[0].title).toBe('My report');
});
