import type { AgentProvider, CodexConfig } from './codex';
import type { OpenCodeOptions } from './opencode';
import type { AntigravityOptions } from './antigravity';
/** 'claude' is the Claude Code CLI (subscription login, tools, agentic).
 *  'anthropic' is the Messages API with your own key — plain chat only. */
export type LlmProvider = 'claude' | 'anthropic' | 'openai' | 'openrouter' | 'gemini' | 'ollama' | 'lmstudio';

/** Where a Claude Code panel's CLI traffic goes. 'anthropic' = the CLI's
 *  normal path (subscription login), untouched. Every other gateway injects
 *  ANTHROPIC_BASE_URL/AUTH_TOKEN into that panel's process only:
 *  'openrouter' = openrouter.ai, 'ollama' = the local Ollama server
 *  (Anthropic-compatible since v0.14), 'custom' = any other
 *  Anthropic-compatible URL (llama.cpp server, LiteLLM, …). */
export interface ClaudeRouting {
  gateway: 'anthropic' | 'openrouter' | 'ollama' | 'custom';
  /** Gateway-side model id mapped onto the sonnet/opus tiers
   *  (e.g. "qwen/qwen3-coder:free" or "qwen3:30b-a3b-q8_0"). */
  model?: string;
  /** Model id for the haiku tier (background/fast tasks); falls back to `model`. */
  smallModel?: string;
  /** Base URL for gateway 'custom' (must speak the Anthropic Messages API). */
  customBaseUrl?: string;
}

export type ThinkingMode = 'auto' | 'think' | 'think_hard' | 'think_harder' | 'ultrathink';

export interface LlmConfig {
  provider: LlmProvider;
  model: string;
  systemPrompt: string;
  temperature?: number;
  baseUrl?: string;
}

/** One turn carried over when a panel is forked. */
export interface ForkMessage {
  role: 'user' | 'assistant';
  content: string;
  timestamp?: string;
}

/** Conversation inherited from another panel via Fork. */
export interface ForkContext {
  sourceId: string;
  sourceName: string;
  sourceProvider: string;
  transcript: ForkMessage[];
  /** True until the first send attaches the transcript to the outgoing message. */
  pending: boolean;
  /** Sent automatically once the panel is ready, then cleared. */
  openingMessage?: string;
}

export interface InstanceConfig {
  agentProvider?: AgentProvider;
  opencode?: OpenCodeOptions;
  antigravity?: AntigravityOptions;
  codex?: Partial<Pick<CodexConfig, 'effort' | 'sandbox' | 'approvalPolicy' | 'approvalsReviewer' | 'executablePath'>>;
  cwd: string;
  model: string;
  dangerouslySkipPermissions: boolean;
  permissionMode: string;
  allowedTools: string[];
  /** Names of limited tool servers that this Claude panel gets (Settings → Claude tools). */
  claudeTools?: string[];
  maxBudget: number;
  systemPrompt: string;
  agentMode: boolean;
  llmConfig?: LlmConfig;
  /** Chosen at creation and fixed for the session's lifetime — chat and
   *  terminal are separate Claude sessions. Legacy instances default to chat. */
  panelView?: 'chat' | 'terminal';
  /** Per-panel Claude Code gateway routing. Absent = normal Anthropic path. */
  routing?: ClaudeRouting;
  /** Set when this panel was forked from another one. Persists with the workspace. */
  fork?: ForkContext;
}

export interface ClaudeInstance {
  id: string;
  name: string;
  color: string;
  config: InstanceConfig;
  status: 'starting' | 'running' | 'stopped' | 'error';
  hibernation?: import('../lib/panelHibernationPolicy').PanelHibernation;
  claudeSessionId?: string;
  codexThreadId?: string;
  codexHasTurns?: boolean;
  codexResumable?: boolean;
  opencodeSessionId?: string;
  opencodeDataId?: string;
  /** agy's conversation ID, reported by its init event; resumed with --conversation. */
  antigravityConversationId?: string;
  /** Names this panel's transcript file in TesaWorks's data directory. */
  antigravityDataId?: string;
}

export const INSTANCE_COLORS: string[] = [
  '#4a9eff',
  '#ff6b6b',
  '#51cf66',
  '#ffd43b',
  '#cc5de8',
  '#ff922b',
  '#20c997',
  '#f06595',
];
