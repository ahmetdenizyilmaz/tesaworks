import { create } from 'zustand';
import { createJSONStorage, persist } from 'zustand/middleware';
import { reportStorageError } from './storageStatus';

export interface LlmChatMessage {
  id: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  timestamp: number;
  isStreaming?: boolean;
}

interface ConversationState {
  messages: LlmChatMessage[];
  isStreaming: boolean;
  error: string | null;
  cancelled?: boolean;
}

interface LlmChatState {
  conversations: Record<string, ConversationState>;
  identities: Record<string, string>;

  getConversation: (id: string) => ConversationState;
  addUserMessage: (id: string, content: string) => void;
  startStreaming: (id: string) => void;
  appendChunk: (id: string, content: string) => void;
  finishStreaming: (id: string) => void;
  markCancelled: (id: string) => void;
  setError: (id: string, error: string) => void;
  clearConversation: (id: string) => void;
  removeConversation: (id: string) => void;
  /** Restored panels get new runtime IDs. Keep inactive workspace transcripts under stable local keys. */
  remapConversations: (identities: Map<string, string>) => void;
}

const EMPTY_CONVERSATION: ConversationState = {
  messages: [],
  isStreaming: false,
  error: null,
};

export const useLlmChatStore = create<LlmChatState>()(
  persist(
    (set, get) => ({
      conversations: {},
      identities: {},

      getConversation: (id: string) => {
        return get().conversations[id] ?? EMPTY_CONVERSATION;
      },

      addUserMessage: (id: string, content: string) => {
        set((state) => {
          const conv = state.conversations[id] ?? { ...EMPTY_CONVERSATION };
          return {
            conversations: {
              ...state.conversations,
              [id]: {
                ...conv,
                error: null,
                messages: [
                  ...conv.messages,
                  {
                    id: crypto.randomUUID(),
                    role: 'user' as const,
                    content,
                    timestamp: Date.now(),
                  },
                ],
              },
            },
          };
        });
      },

      startStreaming: (id: string) => {
        set((state) => {
          const conv = state.conversations[id] ?? { ...EMPTY_CONVERSATION };
          return {
            conversations: {
              ...state.conversations,
              [id]: {
                ...conv,
                isStreaming: true,
                error: null,
                cancelled: false,
                messages: [
                  ...conv.messages,
                  {
                    id: crypto.randomUUID(),
                    role: 'assistant' as const,
                    content: '',
                    timestamp: Date.now(),
                    isStreaming: true,
                  },
                ],
              },
            },
          };
        });
      },

      appendChunk: (id: string, content: string) => {
        set((state) => {
          const conv = state.conversations[id];
          if (!conv || conv.messages.length === 0) return state;

          const messages = [...conv.messages];
          const last = messages[messages.length - 1];
          if (last.role === 'assistant' && last.isStreaming) {
            messages[messages.length - 1] = {
              ...last,
              content: last.content + content,
            };
          }

          return {
            conversations: {
              ...state.conversations,
              [id]: { ...conv, messages },
            },
          };
        });
      },

      finishStreaming: (id: string) => {
        set((state) => {
          const conv = state.conversations[id];
          if (!conv) return state;

          const messages = conv.messages.map((msg) =>
            msg.isStreaming ? { ...msg, isStreaming: false } : msg,
          );

          return {
            conversations: {
              ...state.conversations,
              [id]: { ...conv, isStreaming: false, messages },
            },
          };
        });
      },

      markCancelled: (id: string) => set(state => {
        const conv = state.conversations[id];
        return conv?.isStreaming ? { conversations: { ...state.conversations, [id]: { ...conv, cancelled: true } } } : state;
      }),

      setError: (id: string, error: string) => {
        set((state) => {
          const conv = state.conversations[id] ?? { ...EMPTY_CONVERSATION };
          // If there's a streaming message, finish it and mark error
          const messages = conv.messages.map((msg) =>
            msg.isStreaming ? { ...msg, isStreaming: false } : msg,
          );

          return {
            conversations: {
              ...state.conversations,
              [id]: { ...conv, isStreaming: false, error, messages },
            },
          };
        });
      },

      clearConversation: (id: string) => {
        set((state) => ({
          conversations: {
            ...state.conversations,
            [id]: { ...EMPTY_CONVERSATION },
          },
        }));
      },

      remapConversations: (identities) => {
        set((state) => {
          const byIdentity = new Map<string, ConversationState>();
          for (const [id, conv] of Object.entries(state.conversations)) {
            const stable = state.identities[id] ?? id;
            byIdentity.set(stable, conv.isStreaming ? {
              ...conv, isStreaming: false,
              messages: conv.messages.map(msg => msg.isStreaming ? { ...msg, isStreaming: false } : msg),
            } : conv);
          }
          const next = new Map<string, ConversationState>();
          for (const [id, stable] of identities) {
            const conv = byIdentity.get(stable);
            if (conv) next.set(id, conv);
            byIdentity.delete(stable);
          }
          return {
            identities: Object.fromEntries(identities),
            conversations: Object.fromEntries([...byIdentity, ...next]),
          };
        });
      },

      removeConversation: (id: string) => {
        set((state) => {
          const { [id]: _, ...rest } = state.conversations;
          const { [id]: _identity, ...identities } = state.identities;
          return { conversations: rest, identities };
        });
      },
    }),
    {
      name: 'tessera-llm-chats',
      storage: createJSONStorage<Pick<LlmChatState, 'identities' | 'conversations'>>(() => {
        const storage = localStorage;
        return {
          getItem: key => storage.getItem(key),
          removeItem: key => storage.removeItem(key),
          setItem(key, value) {
            try {
              storage.setItem(key, value);
              reportStorageError('chats');
            } catch {
              // A full disk should never interrupt receiving a live reply.
              reportStorageError('chats', 'Local API chat history could not be saved. Copy important replies before closing.');
            }
          },
        };
      }),
      partialize: (state) => ({
        identities: state.identities,
        // Only persist conversations (not streaming state)
        conversations: Object.fromEntries(
          Object.entries(state.conversations).map(([id, conv]) => [
            id,
            {
              messages: conv.messages.map((msg) => ({ ...msg, isStreaming: false })),
              isStreaming: false,
              error: null,
            },
          ]),
        ),
      }),
    },
  ),
);
