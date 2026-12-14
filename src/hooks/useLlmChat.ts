import { useEffect, useCallback } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { useLlmChatStore } from '../store/llmChatStore';
import { useInstanceStore } from '../store/instanceStore';
import { LLM_PROVIDERS } from '../types/llmProviders';
import type { LlmProvider } from '../types/instance';

/**
 * Rebuild the Rust-side LLM session for a restored panel from its saved
 * llmConfig, fetching the API key from the keyring when the provider needs
 * one. Returns false when there is nothing to rebuild from.
 */
async function recreateLlmSession(instanceId: string, requestId: string): Promise<boolean> {
  const inst = useInstanceStore.getState().instances.get(instanceId);
  const cfg = inst?.config.llmConfig;
  if (!cfg) return false;
  const meta = LLM_PROVIDERS[cfg.provider as Exclude<LlmProvider, 'claude'>];
  if (!meta) return false;

  let apiKey: string | null = null;
  if (meta.requiresApiKey) {
    try {
      apiKey = await invoke<string | null>('llm_get_api_key', { provider: cfg.provider });
    } catch {
      apiKey = null;
    }
    if (!apiKey) return false; // key gone from the keyring — send will fail with a clear error
  }

  if (!canSend(instanceId, requestId)) return false;
  try {
    await invoke('llm_create_session', {
      id: instanceId,
      provider: cfg.provider,
      model: cfg.model,
      baseUrl: cfg.baseUrl || meta.defaultBaseUrl,
      apiKey,
      systemPrompt: cfg.systemPrompt || '',
      temperature: cfg.provider === 'anthropic' ? null : cfg.temperature ?? null,
    });
    if (!useInstanceStore.getState().instances.has(instanceId)) {
      await invoke('llm_destroy_session', { id: instanceId });
      return false;
    }
    return true;
  } catch (err) {
    console.error('[useLlmChat] session recreation failed:', err);
    return false;
  }
}


interface ChunkPayload {
  requestId: string;
  content: string;
}

interface ErrorPayload {
  requestId: string;
  error: string;
}

// Streams belong to the instance. Switching groups or moving a view between
// windows unmounts React without closing the provider session.
const listeners = new Map<string, Promise<void>>();

function currentRequest(id: string, requestId?: string) {
  const conv = useLlmChatStore.getState().conversations[id];
  return useInstanceStore.getState().instances.has(id) && conv?.isStreaming
    && (!requestId || conv.messages.at(-1)?.id === requestId);
}

function canSend(id: string, requestId: string) {
  return currentRequest(id, requestId) && !useLlmChatStore.getState().conversations[id].cancelled;
}

function watchSession(id: string): Promise<void> {
  const current = listeners.get(id);
  if (current) return current;
  const handlers: UnlistenFn[] = [];
  let disposed = false;
  const stop = useInstanceStore.subscribe(state => {
    if (!state.instances.has(id)) dispose();
  });
  function dispose() {
    if (disposed) return;
    disposed = true;
    stop();
    listeners.delete(id);
    for (const unlisten of handlers) unlisten();
  }
  const track = (unlisten: UnlistenFn) => {
    if (disposed) unlisten();
    else handlers.push(unlisten);
  };
  const chat = useLlmChatStore.getState;
  const ready = Promise.all([
    listen<ChunkPayload>(`llm-chunk-${id}`, ({payload}) => {
      if (!disposed && payload.content && canSend(id, payload.requestId)) chat().appendChunk(id, payload.content);
    }).then(track),
    listen<string>(`llm-done-${id}`, ({payload}) => {
      if (!disposed && currentRequest(id, payload)) chat().finishStreaming(id);
    }).then(track),
    listen<ErrorPayload>(`llm-error-${id}`, ({payload}) => {
      if (!disposed && currentRequest(id, payload.requestId)) chat().setError(id, payload.error);
    }).then(track),
  ]).then(() => undefined).catch(error => { dispose(); throw error; });
  listeners.set(id, ready);
  return ready;
}

export function useLlmChat(instanceId: string) {
  const store = useLlmChatStore;
  const conversation = store((s) => s.getConversation(instanceId));
  useEffect(() => {
    if (useInstanceStore.getState().instances.has(instanceId)) {
      void watchSession(instanceId).catch(error => console.error('Could not listen for replies', error));
    }
  }, [instanceId]);

  const sendMessage = useCallback(
    async (text: string) => {
      if (!useInstanceStore.getState().instances.has(instanceId) || store.getState().getConversation(instanceId).isStreaming) return;
      store.getState().addUserMessage(instanceId, text);
      store.getState().startStreaming(instanceId);

      // Build full message array from store
      const conv = store.getState().getConversation(instanceId);
      const messages = conv.messages
        .filter((m) => !m.isStreaming)
        .map((m) => ({ role: m.role, content: m.content }));

      const requestId = conv.messages.at(-1)!.id;
      const payload = { id: instanceId, requestId, messagesJson: JSON.stringify(messages) };
      try {
        await watchSession(instanceId);
        if (!canSend(instanceId, requestId)) return;
        try {
          await invoke('llm_send_message', payload);
        } catch (err) {
          // A restored panel may need to rebuild its in-memory session once.
          if (!String(err).includes('Session not found') || !canSend(instanceId, requestId)
            || !await recreateLlmSession(instanceId, requestId)) throw err;
          if (!canSend(instanceId, requestId)) return;
          await invoke('llm_send_message', payload);
        }
        // If cancellation raced the send, cancel the accepted request too.
        if (currentRequest(instanceId, requestId) && !canSend(instanceId, requestId)) {
          await invoke('llm_cancel', { id: instanceId, requestId });
        }
      } catch (err) {
        if (canSend(instanceId, requestId)) store.getState().setError(instanceId, String(err));
      } finally {
        if (currentRequest(instanceId, requestId) && !canSend(instanceId, requestId)) {
          store.getState().finishStreaming(instanceId);
        }
      }
    },
    [instanceId],
  );

  const cancelStream = useCallback(async () => {
    const requestId = store.getState().conversations[instanceId]?.messages.at(-1)?.id;
    if (!requestId || !canSend(instanceId, requestId)) return;
    store.getState().markCancelled(instanceId);
    try {
      await invoke('llm_cancel', { id: instanceId, requestId });
    } catch (error) {
      if (currentRequest(instanceId, requestId)) store.getState().setError(instanceId, String(error));
    }
  }, [instanceId]);

  return {
    messages: conversation.messages,
    isStreaming: conversation.isStreaming,
    error: conversation.error,
    sendMessage,
    cancelStream,
  };
}
