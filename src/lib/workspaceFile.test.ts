import { beforeEach, expect, it, vi } from 'vitest';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => true) }));
vi.mock('../components/terminal/XTermView', () => ({ clearTerminalState: vi.fn() }));
vi.mock('../hooks/useTerminal', () => ({ destroyTerminal: vi.fn() }));
import { clearTerminalState } from '../components/terminal/XTermView';
import { useChatStore } from '../store/chatStore';
import { useInstanceStore } from '../store/instanceStore';
import { useLayoutStore } from '../store/layoutStore';
import { SETTINGS_VERSION, useSettingsStore } from '../store/settingsStore';
import type { InstanceConfig } from '../types/instance';
import { loadWorkspaceFile, workspaceFile } from './workspaceFile';

const config = { cwd: 'C:/project', model: 'sonnet', systemPrompt: '', permissionMode: 'default', dangerouslySkipPermissions: false,
  allowedTools: [], maxBudget: 0, agentMode: false } as InstanceConfig;
const workspace = { version: 3, savedAt: 1, instances: [], layout: { tabOrder: [], activeTabId: null, focusedId: null, layoutConfig: null,
  panelRects: {}, stealFraction: { x: 0.5, y: 0.5 }, panelTypes: {}, widgetKinds: {} }, groups: {}, plugins: [] };
const settings = () => useSettingsStore.getState().settings;

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: vi.fn(), removeItem: vi.fn() });
  useSettingsStore.getState().resetSettings();
  useInstanceStore.setState({ instances: new Map() });
  useLayoutStore.setState({ tabOrder: [], panelTypes: {}, panelRects: new Map(), layoutConfig: null, widgetKinds: {}, activeTabId: null, focusedId: null });
});

it('keeps what new panels may do when the file is from before that default changed', () => {
  const antigravity = { model: 'gemini-3.8-flash', effort: 'high', permission: 'review', sandbox: false, executablePath: '' };
  const old = { defaultPermissionMode: 'default', defaultSkipPermissions: true, defaultCodexPermissionMode: 'workspace-write',
    antigravityDefaults: antigravity, lastSessionPreset: { kind: 'antigravity', antigravity, cwd: 'C:/p' }, fontSize: 19 };
  loadWorkspaceFile(JSON.stringify({ version: 2, settings: old, workspace }));
  expect(settings()).toMatchObject({ defaultPermissionMode: 'bypassPermissions', defaultSkipPermissions: false,
    defaultCodexPermissionMode: 'danger-full-access', lastSessionPreset: null, fontSize: 19,
    antigravityDefaults: { ...antigravity, permission: 'skip' } });
  loadWorkspaceFile(JSON.stringify({ version: 1, settings: old, instances: [{ id: 'a', name: 'A', color: '#fff', config }], tabOrder: ['a'], activeTabId: 'a' }));
  expect(settings().defaultPermissionMode).toBe('bypassPermissions');
});

it('restores a choice that was saved with this version', () => {
  useSettingsStore.getState().updateSettings({ defaultPermissionMode: 'plan' });
  const text = workspaceFile();
  expect(JSON.parse(text)).toMatchObject({ version: 2, settingsVersion: SETTINGS_VERSION });
  useSettingsStore.getState().resetSettings();
  loadWorkspaceFile(text);
  expect(settings().defaultPermissionMode).toBe('plan');
});

it('leaves nothing of the replaced panels in memory, and everything if the file is not valid', () => {
  const id = useInstanceStore.getState().addInstance(config, 'Old');
  useChatStore.getState().initSession(id);
  expect(() => loadWorkspaceFile(JSON.stringify({ version: 2, workspace: { version: 9 } }))).toThrow();
  expect(() => loadWorkspaceFile(JSON.stringify({ version: 7 }))).toThrow('Unsupported');
  expect(useChatStore.getState().sessions.has(id)).toBe(true);
  loadWorkspaceFile(JSON.stringify({ version: 2, workspace }));
  expect(useInstanceStore.getState().instances.size).toBe(0);
  expect(useChatStore.getState().sessions.has(id)).toBe(false);
  expect(clearTerminalState).toHaveBeenCalledWith(id);
});
