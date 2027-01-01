import { useCallback } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { rejoinChat } from '../lib/rejoin';
import { useChatStore } from '../store/chatStore';
import type {
  ChatMessage,
  StreamResult,
  StreamSystemEvent,
  PendingControlRequest,
  ControlResponsePayload,
} from '../types/stream';

interface SpawnOptions {
  model?: string;
  systemPrompt?: string;
  sessionId?: string;
  mcpConfigPath?: string;
  claudeTools?: string[];
  permissionMode?: string;
  allowedTools?: string[];
  dangerouslySkipPermissions?: boolean;
  /** Per-panel routing env (e.g. ANTHROPIC_BASE_URL → OpenRouter). */
  env?: Record<string, string> | null;
}

interface UseStreamJsonReturn {
  messages: ChatMessage[];
  isStreaming: boolean;
  controlRequests: PendingControlRequest[];
  systemInfo: StreamSystemEvent | null;
  result: StreamResult | null;
  error: string | null;
  /** Register/refresh the instance config on the Rust side (idempotent —
   *  the process itself spawns lazily on the first send). */
  spawn: (cwd: string, options?: SpawnOptions) => Promise<void>;
  /** Answer a pending control request (permission / AskUserQuestion / plan) */
  respondControl: (requestId: string, response: ControlResponsePayload) => Promise<void>;
  /** Stop the current turn. The process and the conversation stay. */
  interrupt: () => Promise<void>;
}

/**
 * Hook for the persistent stream-JSON chat pipeline.
 *
 * Data delivery: Rust pushes NDJSON line batches into the webview via eval(),
 * calling window.__streamPushBatch() which is registered by streamBridge.ts.
 */
export function useStreamJson(instanceId: string): UseStreamJsonReturn {
  const session = useChatStore((s) => s.sessions.get(instanceId));
  const initSession = useChatStore((s) => s.initSession);
  const removeControlRequest = useChatStore((s) => s.removeControlRequest);
  const setStreaming = useChatStore((s) => s.setStreaming);

  const spawn = useCallback(async (cwd: string, options?: SpawnOptions) => {
    // Only initialize the UI session if none exists — stream_configure is
    // called on every mount and must not wipe an existing transcript.
    if (!useChatStore.getState().sessions.get(instanceId)) {
      initSession(instanceId);
    }

    await invoke('stream_configure', {
      id: instanceId,
      cwd,
      model: options?.model || null,
      systemPrompt: options?.systemPrompt || null,
      sessionId: options?.sessionId || null,
      mcpConfigPath: options?.mcpConfigPath || null,
      claudeTools: options?.claudeTools ?? null,
      permissionMode: options?.permissionMode || null,
      allowedTools: options?.allowedTools && options.allowedTools.length > 0 ? options.allowedTools : null,
      dangerouslySkipPermissions: options?.dangerouslySkipPermissions ?? false,
      env: options?.env ?? null,
    });
    const running = await rejoinChat(instanceId);
    if (running?.busy) {
      // Joined in the middle of a turn. History only loads into an idle chat,
      // so put it back before showing the turn as running.
      const history = options?.sessionId
        ? await invoke<Array<{ role: string; content: string; timestamp?: string | null }>>('session_load_history',
          { sessionId: options.sessionId, projectPath: cwd }).catch(() => []) : [];
      if (history?.length) {
        initSession(instanceId);
        useChatStore.getState().seedHistory(instanceId, history);
      }
      setStreaming(instanceId, true);
    }
    if (running?.requests.length) window.__streamPushBatch?.(instanceId, running.requests);
  }, [instanceId, initSession, setStreaming]);

  const respondControl = useCallback(async (requestId: string, response: ControlResponsePayload) => {
    // The card stays until Claude has the answer. Without it, the turn would
    // wait for an answer that nobody could give any more.
    try {
      await invoke('stream_control_response', { id: instanceId, requestId, response });
    } catch (error) {
      useChatStore.getState().setError(instanceId, `Your answer did not reach Claude: ${String(error)}`);
      throw error;
    }
    removeControlRequest(instanceId, requestId);
  }, [instanceId, removeControlRequest]);

  const interrupt = useCallback(async () => {
    useChatStore.getState().setStopping(instanceId, true);
    try {
      await invoke('stream_control_request', {
        id: instanceId,
        subtype: 'interrupt',
        payload: null,
      });
    } catch (err) {
      console.warn(`[useStreamJson:${instanceId}] interrupt failed:`, err);
      // Process may already be gone — clear the spinner either way
      setStreaming(instanceId, false);
    }
  }, [instanceId, setStreaming]);

  return {
    messages: session?.messages ?? [],
    isStreaming: session?.isStreaming ?? false,
    controlRequests: session?.controlRequests ?? [],
    systemInfo: session?.systemInfo ?? null,
    result: session?.result ?? null,
    error: session?.error ?? null,
    spawn,
    respondControl,
    interrupt,
  };
}
