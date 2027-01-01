import { invoke } from '@tauri-apps/api/core';
import { homeDir } from '@tauri-apps/api/path';
import { useLayoutStore, notifyPanelLimit } from '../store/layoutStore';
import { useInstanceStore } from '../store/instanceStore';
import { getPanelLocations, useGroupStore } from '../store/groupStore';
import { useSettingsStore } from '../store/settingsStore';
import { usePluginStore } from '../store/pluginStore';
import { useWizardStore, type WizardRoute } from '../store/wizardStore';
import { LLM_PROVIDERS } from '../types/llmProviders';
import type { InstanceConfig, LlmConfig, LlmProvider, ClaudeRouting } from '../types/instance';
import type { LastSessionPreset } from '../types/session';
import { applyForkToInstance } from './forkActions';
import { focusShortcutPanel } from './panelShortcuts';
import { canPlacePanel, panelDestination, placePanel } from './panelPlacement';

/** THE creation entry point: every +/Ctrl+N/menu trigger funnels here. */
export function openNewSessionWizard(destination = useGroupStore.getState().getCurrentGroupId()): void {
  const existingId = Object.entries(useLayoutStore.getState().widgetKinds)
    .find(([, kind]) => kind === 'new-session')?.[0];
  // Reuse normal panel navigation: recompute focus sizing, reveal maximized
  // panels, and enter the wizard's group without resetting its selections.
  if (existingId && focusShortcutPanel(existingId)) return;

  if (!canPlacePanel(destination)) { notifyPanelLimit(); return; }
  const id = `widget-new-session-${Date.now()}`;
  useLayoutStore.setState(s => ({ widgetKinds: { ...s.widgetKinds, [id]: 'new-session' } }));
  placePanel(id, 'widget', destination);
  useWizardStore.getState().reset();
}

export function createGroupPanel(destination = useGroupStore.getState().getCurrentGroupId(), replacingId?: string): void {
  if (!canPlacePanel(destination, replacingId)) { notifyPanelLimit(); return; }
  const groupId = useGroupStore.getState().createGroup(destination);
  placePanel(groupId, 'group', destination, replacingId);
}

export function createPluginPanel(pluginName: string, destination = useGroupStore.getState().getCurrentGroupId(), replacingId?: string): void {
  if (!canPlacePanel(destination, replacingId)) { notifyPanelLimit(); return; }
  const instanceId = usePluginStore.getState().createInstance(pluginName);
  if (instanceId) {
    placePanel(instanceId, 'plugin', destination, replacingId);
  }
}

/** Guard tolerating the wizard's own slot, then remove-the-wizard FIRST so
 *  addPanel's internal limit check can't refuse and orphan the new instance. */
export function replaceWizard(wizardId: string, fn: (destination: string | null, replacingId: string) => void): void {
  const destination = panelDestination(wizardId);
  if (!canPlacePanel(destination, wizardId)) { notifyPanelLimit(); return; }
  fn(destination, wizardId);
}

/** Which keyring provider (if any) a route needs, and its display identity. */
export function routeMeta(route: WizardRoute): {
  branch: 'claude' | 'llm' | 'codex' | 'opencode' | 'antigravity';
  provider: Exclude<LlmProvider, 'claude'> | null;
  keyProvider: string | null;
  gateway?: ClaudeRouting['gateway'];
  label: string;
} {
  switch (route) {
    case 'opencode': return { branch: 'opencode', provider: null, keyProvider: null, label: 'OpenCode · API & local models' };
    case 'antigravity': return { branch: 'antigravity', provider: null, keyProvider: null, label: 'Antigravity · Google sign-in' };
    case 'codex': return { branch: 'codex', provider: null, keyProvider: null, label: 'Codex · CLI login' };
    case 'claude-sub': return { branch: 'claude', provider: null, keyProvider: null, gateway: 'anthropic', label: 'Claude · subscription' };
    case 'gw-openrouter': return { branch: 'claude', provider: 'openrouter', keyProvider: 'openrouter', gateway: 'openrouter', label: 'OpenRouter gateway' };
    case 'gw-ollama': return { branch: 'claude', provider: 'ollama', keyProvider: null, gateway: 'ollama', label: 'Ollama · local' };
    case 'gw-custom': return { branch: 'claude', provider: null, keyProvider: null, gateway: 'custom', label: 'Custom URL' };
    case 'api-anthropic': return { branch: 'llm', provider: 'anthropic', keyProvider: 'anthropic', label: 'Claude API chat' };
    case 'api-openai': return { branch: 'llm', provider: 'openai', keyProvider: 'openai', label: 'OpenAI chat' };
    case 'api-gemini': return { branch: 'llm', provider: 'gemini', keyProvider: 'gemini', label: 'Gemini chat' };
    case 'api-lmstudio': return { branch: 'llm', provider: 'lmstudio', keyProvider: null, label: 'LM Studio chat' };
    case 'api-ollama': return { branch: 'llm', provider: 'ollama', keyProvider: null, label: 'Ollama chat' };
  }
}

export async function checkKey(provider: string): Promise<void> {
  const { keys } = useWizardStore.getState();
  if (keys[provider] !== undefined) return;
  let value = '';
  try {
    value = (await invoke<string | null>('llm_get_api_key', { provider })) ?? '';
  } catch {
    value = '';
  }
  useWizardStore.getState().set({ keys: { ...useWizardStore.getState().keys, [provider]: value } });
}

export async function saveKey(provider: string, key: string): Promise<boolean> {
  try {
    await invoke('llm_set_api_key', { provider, key: key.trim() });
    useWizardStore.getState().set({
      keys: { ...useWizardStore.getState().keys, [provider]: key.trim() },
      keyEntryFor: null,
    });
    return true;
  } catch (err) {
    console.error(`Failed to save ${provider} key:`, err);
    return false;
  }
}

function resolveLlmBaseUrl(provider: Exclude<LlmProvider, 'claude'>): string {
  const settings = useSettingsStore.getState().settings;
  const meta = LLM_PROVIDERS[provider];
  if (provider === 'ollama') return settings.ollamaBaseUrl || meta.defaultBaseUrl;
  if (provider === 'lmstudio') return settings.lmstudioBaseUrl || meta.defaultBaseUrl;
  return meta.defaultBaseUrl;
}

const creating = new Set<string>();

/** The Add flow: turn the wizard panel into the configured session panel.
 *  Once: a double click must not create two. */
export async function createFromWizard(wizardPanelId: string): Promise<void> {
  if (creating.has(wizardPanelId) || !getPanelLocations().has(wizardPanelId)) return;
  creating.add(wizardPanelId);
  try { await createSession(wizardPanelId); } finally { creating.delete(wizardPanelId); }
}

async function createSession(wizardPanelId: string): Promise<void> {
  const s = useWizardStore.getState();
  if (!s.panelView || !s.route) return;
  const meta = routeMeta(s.route);
  if (meta.branch === 'codex' || meta.branch === 'opencode' || meta.branch === 'antigravity') return;

  const destination = panelDestination(wizardPanelId);
  if (!canPlacePanel(destination, wizardPanelId)) { notifyPanelLimit(); return; }

  const settings = useSettingsStore.getState().settings;
  let preset: LastSessionPreset;

  if (meta.branch === 'claude') {
    const cwd = s.cwd || (await homeDir().catch(() => ''));
    // Routed sessions open directly ON the chosen gateway model: pass it as
    // --model instead of a tier alias, so the session starts switched (the
    // same as running /model immediately) and the TUI shows the real name.
    // The routing env still maps the tier aliases as a fallback.
    const routedModel = meta.gateway && meta.gateway !== 'anthropic' ? s.routeModel.trim() : '';
    const config: InstanceConfig = {
      cwd,
      model: routedModel || s.claudeTier,
      dangerouslySkipPermissions: s.skipPermissions,
      permissionMode: s.permissionMode,
      allowedTools: s.allowedTools.split(',').map((t) => t.trim()).filter(Boolean),
      maxBudget: s.maxBudget,
      systemPrompt: s.systemPrompt,
      agentMode: settings.defaultAgentMode,
      panelView: s.panelView,
      routing: meta.gateway === 'anthropic'
        ? undefined
        : {
            gateway: meta.gateway!,
            model: s.routeModel.trim() || undefined,
            customBaseUrl: meta.gateway === 'custom' ? s.customBaseUrl.trim() || undefined : undefined,
          },
    };
    const id = useInstanceStore.getState().addInstance(config);
    await applyForkToInstance(id);
    placePanel(id, 'terminal', destination, wizardPanelId);

    preset = {
      kind: 'claude',
      panelView: s.panelView,
      gateway: meta.gateway,
      routeModel: s.routeModel.trim() || undefined,
      customBaseUrl: meta.gateway === 'custom' ? s.customBaseUrl.trim() || undefined : undefined,
      model: s.claudeTier,
      cwd,
    };
    useSettingsStore.getState().updateSettings({
      lastSessionPreset: preset,
      lastModel: s.claudeTier,
      lastPanelView: s.panelView,
      lastCwd: cwd,
    });
    return;
  }

  // LLM chat branch — mirrors NewLlmDialog.handleCreate
  const provider = meta.provider!;
  const providerMeta = LLM_PROVIDERS[provider];
  const apiKey = s.keys[meta.keyProvider ?? ''] || null;
  const baseUrl = resolveLlmBaseUrl(provider);
  const model = s.routeModel.trim() || providerMeta.models[0] || '';

  const llmConfig: LlmConfig = {
    provider,
    model,
    systemPrompt: s.systemPrompt,
    // Claude rejects temperature on current models
    temperature: provider === 'anthropic' ? undefined : s.temperature,
    baseUrl,
  };
  const id = useInstanceStore.getState().addInstance(
    {
      cwd: '.',
      model,
      dangerouslySkipPermissions: false,
      permissionMode: 'default',
      allowedTools: [],
      maxBudget: 0,
      systemPrompt: s.systemPrompt,
      agentMode: false,
      llmConfig,
    },
    `${providerMeta.displayName} Chat`,
  );
  await applyForkToInstance(id);
  try {
    await invoke('llm_create_session', {
      id,
      provider,
      model,
      baseUrl,
      apiKey: providerMeta.requiresApiKey ? apiKey : null,
      systemPrompt: s.systemPrompt,
      temperature: provider === 'anthropic' ? null : s.temperature,
    });
  } catch (err) {
    console.error('Failed to create LLM session:', err);
  }
  placePanel(id, 'llm', destination, wizardPanelId);

  preset = {
    kind: 'llm',
    panelView: s.panelView,
    llmProvider: provider,
    model,
    cwd: '.',
  };
  useSettingsStore.getState().updateSettings({ lastSessionPreset: preset });
}
