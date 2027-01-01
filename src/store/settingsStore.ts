import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import type { AppSettings } from '../types/session';
import { DEFAULT_OPENCODE_OPTIONS } from '../lib/opencodeConfig';
import { DEFAULT_ANTIGRAVITY_OPTIONS } from '../lib/antigravityConfig';

interface SettingsState {
  settings: AppSettings;
  updateSettings: (partial: Partial<AppSettings>) => void;
  resetSettings: () => void;
}

const LEGACY_FORK_OPENING_MESSAGE = 'Summarize the current situation in short, then wait for my next instruction.';

const DEFAULT_SETTINGS: AppSettings = {
  openCodeDefaults: { ...DEFAULT_OPENCODE_OPTIONS },
  antigravityDefaults: { ...DEFAULT_ANTIGRAVITY_OPTIONS },
  defaultModel: 'opus',
  // New Claude, Codex and Antigravity panels work without asking: the owner's
  // choice. One of the CLI's own modes, so that picking another one for a panel
  // really restricts it; the separate skip switch would stay on beside it.
  defaultPermissionMode: 'bypassPermissions',
  defaultSkipPermissions: false,
  defaultAgentMode: false,
  defaultCodexPermissionMode: 'danger-full-access',
  lastModel: '',
  lastPanelView: 'chat',
  lastCwd: '',
  forkOpeningMessage: '',
  fontSize: 14,
  fontFamily: "'JetBrains Mono', 'Cascadia Code', 'Fira Code', Consolas, monospace",
  gpuTerminals: true,
  openPathsIn: 'preview',
  agentPreviews: 'ask',
  autoSave: true,
  autoUpdateClis: true,
  panelHibernationMinutes: 60,
  autoSaveDir: '',
  systemMonitorInterval: 3000,
  usagePollingInterval: 600000,
  ollamaBaseUrl: '',
  lmstudioBaseUrl: '',
  openaiDefaultModel: 'gpt-4o',
  geminiDefaultModel: 'gemini-2.0-flash',
  theme: 'dark',
  lastSessionPreset: null,
};

/** Raised when a default changed for everybody, see `migrate`. */
export const SETTINGS_VERSION = 3;

export const useSettingsStore = create<SettingsState>()(
  persist(
    (set) => ({
      settings: { ...DEFAULT_SETTINGS },

      updateSettings: (partial: Partial<AppSettings>) => {
        set((state) => ({
          settings: { ...state.settings, ...partial },
        }));
      },

      resetSettings: () => {
        set({ settings: { ...DEFAULT_SETTINGS } });
      },
    }),
    {
      name: 'tessera-settings',
      version: SETTINGS_VERSION,
      // v0 → v1: new instances defaulted to sonnet with permissions bypassed.
      // Persisted settings shadow the defaults above, so without this the new
      // values would never reach anyone who has used the app before.
      migrate: (persisted, version) => {
        const state = persisted as SettingsState | undefined;
        if (!state?.settings) return state as SettingsState;
        const settings = { ...state.settings };
        if (version < 1) {
          settings.defaultModel = 'opus';
          settings.defaultPermissionMode = 'auto';
          settings.defaultSkipPermissions = false;
        }
        // v1 → v2: forks inherit their history without automatically asking for
        // a summary. Clear the old stock prompt, but keep user-written openers.
        if (version < 2 && settings.forkOpeningMessage?.trim() === LEGACY_FORK_OPENING_MESSAGE) {
          settings.forkOpeningMessage = '';
        }
        // v2 → v3: new panels allow everything. Panels that exist keep what they have.
        if (version < 3) {
          settings.defaultPermissionMode = DEFAULT_SETTINGS.defaultPermissionMode;
          settings.defaultSkipPermissions = DEFAULT_SETTINGS.defaultSkipPermissions;
          settings.defaultCodexPermissionMode = DEFAULT_SETTINGS.defaultCodexPermissionMode;
          const { permission } = DEFAULT_ANTIGRAVITY_OPTIONS;
          settings.antigravityDefaults = { ...DEFAULT_ANTIGRAVITY_OPTIONS, ...settings.antigravityDefaults, permission };
          const last = settings.lastSessionPreset;
          if (last?.antigravity) settings.lastSessionPreset = { ...last, antigravity: { ...last.antigravity, permission } };
        }
        return {
          ...state,
          settings,
        };
      },
      merge: (persisted, current) => {
        const p = persisted as SettingsState | undefined;
        return {
          ...current,
          settings: {
            ...current.settings,
            ...(p?.settings ?? {}),
          },
        };
      },
    },
  ),
);
