import { invoke } from '@tauri-apps/api/core';
import { panelDraft, setPanelDraft } from '../hooks/usePanelDraft';
import { useChatStore } from '../store/chatStore';
import { useInstanceStore } from '../store/instanceStore';
import { isPanelSuspended } from '../store/panelHibernationStore';
import { cliStartup } from './cliUpdates';
import { markForkConsumed, peekForkContext } from './forkActions';

export interface QueuedMessage {
  id: string;
  text: string;
  images?: string[];
  timestamp: number;
}

/** Where a panel's waiting messages are kept, see `usePanelDraft`. */
export const QUEUE = 'queue';
const queued = (id: string) => panelDraft<QueuedMessage[]>(id, QUEUE) ?? [];
const streaming = (id: string) => !!useChatStore.getState().sessions.get(id)?.isStreaming;

const sending = new Set<string>();
/** Panels with messages that go out when their turn ends. */
const waiting = new Set<string>();

/**
 * Send a message to a Claude chat now, or as soon as its turn has ended. The
 * messages wait here and not in the composer, which only the focused panel has.
 */
export function submitToClaude(id: string, text: string, images?: string[]): void {
  const message = text.trim();
  if (!message && !images?.length) return;
  setPanelDraft(id, QUEUE, [...queued(id), { id: crypto.randomUUID(), text: message, images, timestamp: Date.now() }]);
  sendNext(id);
}

/** The panel is being closed: its process must not be started again. */
export function dropQueue(id: string): void {
  waiting.delete(id);
  if (queued(id).length) setPanelDraft(id, QUEUE, []);
}

function sendNext(id: string): void {
  const [next, ...rest] = queued(id);
  if (!next || sending.has(id) || isPanelSuspended(id)) return;
  if (streaming(id)) { waiting.add(id); return; }
  setPanelDraft(id, QUEUE, rest);
  sending.add(id);
  void (next.text === '/clear' ? clear(id) : send(id, next.text, next.images)).then(sent => {
    sending.delete(id);
    // After a failure the rest stays in the queue instead of failing as well.
    if (sent) sendNext(id);
  });
}

useChatStore.subscribe(() => {
  for (const id of waiting) {
    if (streaming(id)) continue;
    waiting.delete(id);
    // Not inside the update that ended the turn.
    queueMicrotask(() => sendNext(id));
  }
});

/** End the process, and its context with it. The next message starts a new conversation. */
async function clear(id: string): Promise<boolean> {
  useChatStore.getState().reset(id);
  useInstanceStore.getState().setClaudeSessionId(id, '');
  await invoke('stream_clear', { id }).catch(() => {});
  return true;
}

/** Slash commands go to the CLI like any other message. */
async function send(id: string, message: string, images?: string[]): Promise<boolean> {
  const chat = useChatStore.getState();
  chat.addUserMessage(id, message, images);
  chat.setStreaming(id, true);
  chat.clearError(id);
  // A forked panel attaches the inherited conversation to its first real
  // message. The transcript shows only what the user typed.
  const forkContext = message.startsWith('/') ? null : peekForkContext(id);
  try {
    const update = cliStartup('claude');
    if (update) await update;
    await invoke('stream_send_message', {
      id,
      message: forkContext ? `${forkContext}\n\n${message}` : message,
      images: images && images.length > 0 ? images : null,
    });
    if (forkContext) markForkConsumed(id);
    return true;
  } catch (err) {
    console.error(`[claudeChat:${id}] send failed:`, err);
    useChatStore.setState((state) => {
      const session = state.sessions.get(id);
      if (!session) return state;
      return { sessions: new Map(state.sessions).set(id, { ...session, error: String(err), isStreaming: false }) };
    });
    return false;
  }
}
