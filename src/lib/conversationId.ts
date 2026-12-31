import type { ClaudeInstance } from '../types/instance';

/** The id the panel's agent gave to its conversation, once it has one. */
export function conversationId(inst: ClaudeInstance): string | null {
  switch (inst.config.agentProvider) {
    case 'antigravity': return inst.antigravityConversationId || null;
    case 'opencode': return inst.opencodeSessionId || null;
    case 'codex': return inst.codexThreadId || null;
    default: return inst.claudeSessionId || null;
  }
}
