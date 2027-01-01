import { useInstanceStore } from '../store/instanceStore';
import { SETTINGS_VERSION, useSettingsStore } from '../store/settingsStore';
import type { AdyFile, AdyFileV2, AppSettings, SavedWorkspace } from '../types/session';
import { APP_VERSION } from './buildInfo';
import { releasePanel } from './panelCleanup';
import { deserializeWorkspace, serializeWorkspace } from './workspaceSerializer';

/** The text of an .ady file with the current workspace and settings. */
export function workspaceFile(): string {
  const file: AdyFileV2 = {
    version: 2,
    appVersion: APP_VERSION,
    createdAt: new Date().toISOString(),
    window: { x: 0, y: 0, width: 1200, height: 800, isMaximized: false },
    settings: useSettingsStore.getState().settings,
    settingsVersion: SETTINGS_VERSION,
    workspace: serializeWorkspace(),
  };
  return JSON.stringify(file, null, 2);
}

/**
 * Files without a settings version may be from when new panels asked for every
 * step. Nobody chose that, so what new panels may do stays as it is now.
 */
function settingsOf(file: AdyFile | AdyFileV2): Partial<AppSettings> | undefined {
  const { settings } = file;
  if (!settings || (file.version === 2 && file.settingsVersion)) return settings;
  const { defaultPermissionMode: _, defaultSkipPermissions: _1, defaultCodexPermissionMode: _2, lastSessionPreset: _3, ...rest } = settings;
  if (!rest.antigravityDefaults) return rest;
  const { permission } = useSettingsStore.getState().settings.antigravityDefaults;
  return { ...rest, antigravityDefaults: { ...rest.antigravityDefaults, permission } };
}

/** Replaces the workspace with the one of an .ady file. Throws and changes nothing if it is not valid. */
export function loadWorkspaceFile(text: string): void {
  const file = JSON.parse(text) as AdyFile | AdyFileV2;
  if (file.settings != null && (typeof file.settings !== 'object' || Array.isArray(file.settings))) {
    throw new Error('Invalid workspace settings.');
  }
  const before = [...useInstanceStore.getState().instances.keys()];
  if (file.version === 2) {
    deserializeWorkspace(file.workspace);
  } else if (file.version === 1) {
    // Convert to the v2 SavedWorkspace shape the serializer knows how to migrate
    const legacy: SavedWorkspace = {
      version: 2,
      savedAt: Date.now(),
      instances: file.instances,
      layout: file.layout && file.tabOrder
        ? {
            tabOrder: file.tabOrder,
            activeTabId: file.activeTabId,
            focusedId: file.layout.focusedId,
            layoutConfig: file.layout.layoutConfig,
            panelRects: file.layout.panelRects,
            stealFraction: file.layout.stealFraction ?? 0.5,
            panelTypes: file.layout.panelTypes,
            widgetKinds: file.layout.widgetKinds,
          }
        : undefined,
    };
    deserializeWorkspace(legacy);
  } else {
    throw new Error('Unsupported workspace file version.');
  }
  // Their programs were ended above. Their chats and screens would stay in memory.
  const now = useInstanceStore.getState().instances;
  for (const id of before) if (!now.has(id)) releasePanel(id);

  const settings = settingsOf(file);
  if (settings) useSettingsStore.getState().updateSettings(settings);
}
