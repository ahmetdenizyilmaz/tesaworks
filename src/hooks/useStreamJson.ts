import { useCallback, useRef } from 'react';
import { markForkConsumed, peekForkContext } from '../lib/forkActions';
import { invoke } from '@tauri-apps/api/core';
import { cliStartup } from '../lib/cliUpdates';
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
  send: (message: string, images?: string[]) => Promise<void>;
  /** Answer a pending control request (permission / AskUserQuestion / plan) */
  respondControl: (requestId: string, response: ControlResponsePayload) => Promise<void>;
  /** Abort the current turn — the process survives and stays resumable */
  interrupt: () => Promise<void>;
  /** Stop button: alias for interrupt */
  cancel: () => Promise<void>;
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
  const addUserMessage = useChatStore((s) => s.addUserMessage);
  const clearError = useChatStore((s) => s.clearError);
  const removeControlRequest = useChatStore((s) => s.removeControlRequest);
  const setStreaming = useChatStore((s) => s.setStreaming);
  const sendingRef = useRef(false);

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

  const send = useCallback(async (message: string, images?: string[]) => {
    if (sendingRef.current) {
      console.warn(`[useStreamJson:${instanceId}] send already in progress, ignoring`);
      return;
    }
    sendingRef.current = true;
    addUserMessage(instanceId, message, images);
    setStreaming(instanceId, true);
    clearError(instanceId);
    // A forked panel attaches the inherited conversation to its first real
    // message. The transcript shows only what the user typed.
    const forkContext = message.startsWith('/') ? null : peekForkContext(instanceId);
    try {
      const update = cliStartup('claude');
      if (update) await update;
      await invoke('stream_send_message', {
        id: instanceId,
        message: forkContext ? `${forkContext}\n\n${message}` : message,
        images: images && images.length > 0 ? images : null,
      });
      if (forkContext) markForkConsumed(instanceId);
    } catch (err) {
      console.error(`[useStreamJson:${instanceId}] send failed:`, err);
      useChatStore.setState((state) => {
        const next = new Map(state.sessions);
        const s = next.get(instanceId);
        if (s) {
          next.set(instanceId, { ...s, error: String(err), isStreaming: false });
        }
        return { sessions: next };
      });
    } finally {
      sendingRef.current = false;
    }
  }, [instanceId, addUserMessage, setStreaming, clearError]);

  const respondControl = useCallback(async (requestId: string, response: ControlResponsePayload) => {
    removeControlRequest(instanceId, requestId);
    await invoke('stream_control_response', {
      id: instanceId,
      requestId,
      response,
    });
  }, [instanceId, removeControlRequest]);

  const interrupt = useCallback(async () => {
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
    send,
    respondControl,
    interrupt,
    cancel: interrupt,
  };
}
