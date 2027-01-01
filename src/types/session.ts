import type { CodexConfig, CodexPermissionMode } from './codex';
import type { OpenCodeOptions } from './opencode';
import type { AntigravityOptions } from './antigravity';
import type { InstanceConfig, LlmProvider } from './instance';
import type { WorkspaceSnapshotV3 } from '../lib/workspaceSerializer';

/** Everything the new-session wizard's "last used" quick tile needs to
 *  recreate the previous session in one click. */
export interface LastSessionPreset {
  kind: 'claude' | 'llm' | 'codex' | 'opencode' | 'antigravity';
  opencode?: OpenCodeOptions;
  antigravity?: AntigravityOptions;
  codex?: CodexConfig;
  panelView: 'chat' | 'terminal';
  /** Claude branch: which gateway the CLI was routed through. */
  gateway?: 'anthropic' | 'openrouter' | 'ollama' | 'custom';
  routeModel?: string;
  customBaseUrl?: string;
  /** LLM branch: which API-chat provider. */
  llmProvider?: Exclude<LlmProvider, 'claude'>;
  model: string;
  cwd: string;
}

export interface SessionInfo {
  sessionId: string;
  display: string;
  timestamp: number;
  project: string;
  hasFile: boolean;
}

export interface PanelRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Per-axis focus steal fraction: x = column splits, y = row splits */
export interface StealFraction {
  x: number;
  y: number;
}

export interface LayoutConfig {
  type: 'single' | 'split' | 'half-stack' | 'three-col' | 'quarter-fill' | 'quarters' | 'main' | 'grid';
  direction?: string;
  panelOrder: string[];
  /** Main/sidebar divider for 5+ panels, independent of which panel is focused.
   *  Stored with each layout (including groups); absent in older workspaces. */
  mainWidthPercent?: number;
  /** Exact manually resized physical slots, aligned with panelOrder. Focus
   * rotation assigns different panels to these slots without moving dividers. */
  slotRects?: PanelRect[];
}

export type SnapZone =
  | 'left'
  | 'right'
  | 'top'
  | 'bottom'
  | 'top-left'
  | 'top-right'
  | 'bottom-left'
  | 'bottom-right'
  | 'center';

export interface AppSettings {
  openCodeDefaults: OpenCodeOptions;
  /** Only new Antigravity panels inherit these; existing panels keep their own. */
  antigravityDefaults: AntigravityOptions;
  defaultModel: string;
  defaultPermissionMode: string;
  defaultSkipPermissions: boolean;
  defaultAgentMode: boolean;
  /** Only new Codex panels inherit this; restored panels retain their policy. */
  defaultCodexPermissionMode: CodexPermissionMode;
  /** What the New Instance dialog opens with, carried over from the last
   *  instance actually created. Kept separate from the `default*` fields so
   *  creating an instance never silently rewrites the configured defaults. */
  lastModel: string;
  lastPanelView: 'chat' | 'terminal';
  /** Folder of the last instance the user created. New panels start here
   *  rather than in the home directory — home is where every ad-hoc CLI
   *  session lands, and panels defaulting there kept adopting foreign
   *  conversations. */
  lastCwd: string;
  /** Sent automatically when a forked panel opens. Empty disables it. */
  forkOpeningMessage: string;
  fontSize: number;
  fontFamily: string;
  gpuTerminals: boolean;
  /** Where a clicked file path opens. Ctrl+click always shows it in its folder. */
  openPathsIn: 'preview' | 'folder';
  /** Whether agents may offer previews: a card first, straight away, or not at all. */
  agentPreviews: 'ask' | 'open' | 'off';
  autoSave: boolean;
  autoUpdateClis: boolean;
  /** Zero disables automatic panel hibernation. Counts only TesaWorks running time. */
  panelHibernationMinutes: number;
  autoSaveDir: string;
  systemMonitorInterval: number;
  usagePollingInterval: number;
  // LLM provider settings
  ollamaBaseUrl: string;
  lmstudioBaseUrl: string;
  openaiDefaultModel: string;
  geminiDefaultModel: string;
  theme: string;
  /** One-click recreate source for the wizard's quick tile. */
  lastSessionPreset: LastSessionPreset | null;
}

export interface AdyFile {
  version: 1;
  appVersion: string;
  createdAt: string;
  name?: string;
  window: { x: number; y: number; width: number; height: number; isMaximized: boolean };
  tabOrder: string[];
  activeTabId: string | null;
  instances: Array<{
    id: string;
    name: string;
    color: string;
    config: InstanceConfig;
    claudeSessionId?: string;
    codexThreadId?: string;
  }>;
  settings?: Partial<AppSettings>;
  layout?: {
    layoutConfig: LayoutConfig | null;
    panelRects: Record<string, PanelRect>;
    stealFraction: number;
    focusedId: string | null;
    panelTypes?: Record<string, 'terminal' | 'computer' | 'llm' | 'widget' | 'group' | 'plugin' | 'remote'>;
    widgetKinds?: Record<string, string>;
  };
}

/** .ady workspace files, v2: the workspace body is a full v3 snapshot */
export interface AdyFileV2 {
  version: 2;
  appVersion: string;
  createdAt: string;
  name?: string;
  window: { x: number; y: number; width: number; height: number; isMaximized: boolean };
  settings?: Partial<AppSettings>;
  /** Which defaults these settings know, see `SETTINGS_VERSION`. Missing before 0.9.0. */
  settingsVersion?: number;
  workspace: WorkspaceSnapshotV3;
}

export interface SavedWorkspace {
  version: 2;
  instances: Array<{
    id: string;
    name: string;
    color: string;
    config: InstanceConfig;
    claudeSessionId?: string;
    codexThreadId?: string;
  }>;
  savedAt: number;
  layout?: {
    tabOrder: string[];
    activeTabId: string | null;
    focusedId: string | null;
    layoutConfig: LayoutConfig | null;
    panelRects: Record<string, PanelRect>;
    stealFraction: number;
    panelTypes?: Record<string, 'terminal' | 'computer' | 'llm' | 'widget' | 'group' | 'plugin' | 'remote'>;
    widgetKinds?: Record<string, string>;
  };
}
