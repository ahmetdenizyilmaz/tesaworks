import { useEffect } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { useInstanceStore } from '../store/instanceStore';
import { useUsageStore } from '../store/usageStore';
import { useSettingsStore } from '../store/settingsStore';
import type { UsageInfo } from '../types/ipc';

/** Which structured source knows a panel's usage. Claude: its own session file.
 *  Codex: its own rollout file. Antigravity: the turns TesaWorks recorded in
 *  Activity. Both are tokens only (no list price). OpenCode and API chats record nothing, and Antigravity
 *  terminals report nothing, so they are left out rather than shown as zero. */
export function usageSource(instance: { config: { agentProvider?: string; panelView?: string; cwd: string; llmConfig?: unknown }; claudeSessionId?: string; codexThreadId?: string; antigravityConversationId?: string }): { command: string; args: Record<string, string>; provider: string } | null {
  if (instance.config.llmConfig) return null;
  const provider = instance.config.agentProvider ?? 'claude';
  if (provider === 'claude') return instance.claudeSessionId ? { command: 'session_parse_usage', args: { sessionId: instance.claudeSessionId, projectPath: instance.config.cwd }, provider } : null;
  if (provider === 'codex') return instance.codexThreadId ? { command: 'codex_session_usage', args: { threadId: instance.codexThreadId }, provider } : null;
  if (provider === 'antigravity' && instance.config.panelView !== 'terminal') return instance.antigravityConversationId ? { command: 'activity_session_usage', args: { provider, sessionId: instance.antigravityConversationId }, provider } : null;
  return null;
}

export function useUsagePolling() {
  // Reactive: restart the poller whenever the interval setting changes
  const interval = useSettingsStore((s) => s.settings.usagePollingInterval);

  useEffect(() => {
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    const pollUsage = async () => {
      const codexPanels = new Map<string, string[]>();
      for (const [id, instance] of useInstanceStore.getState().instances) {
        if (disposed) return;
        if (instance.status !== 'running') continue;
        const source = usageSource(instance);
        if (!source) continue;
        if (source.provider === 'codex') {
          const threadId = source.args.threadId;
          const panels = codexPanels.get(threadId) ?? [];
          panels.push(id);
          codexPanels.set(threadId, panels);
          continue;
        }
        try {
          const usage = await invoke<UsageInfo>(source.command, source.args);
          if (!disposed && usage) useUsageStore.getState().setUsage(id, { ...usage, provider: source.provider });
        } catch {
          // Silently skip failed usage polls
        }
      }
      if (!disposed && codexPanels.size) {
        try {
          const totals = await invoke<Record<string, UsageInfo>>('codex_sessions_usage', { threadIds: [...codexPanels.keys()] });
          if (disposed) return;
          for (const [threadId, ids] of codexPanels) {
            for (const id of ids) {
              if (totals[threadId] && useInstanceStore.getState().instances.get(id)?.codexThreadId === threadId) {
                useUsageStore.getState().setUsage(id, { ...totals[threadId], provider: 'codex' });
              }
            }
          }
        } catch { /* Retry on the next poll. */ }
      }
      if (!disposed) timer = setTimeout(pollUsage, interval);
    };

    // Initial poll after a delay
    timer = setTimeout(pollUsage, 5000);

    return () => {
      disposed = true;
      clearTimeout(timer);
    };
  }, [interval]);
}
