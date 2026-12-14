export type Identity = { agent: string; model?: string | null };
export type ModelIcon = 'claude' | 'codex' | 'gemini' | 'antigravity' | 'openrouter' | 'opencode' | 'ollama' | 'chat';

// Only known family names are safe to put on a shareable chat card. A
// provider can run models from another family, so prefer the recorded model.
export function identity(source?: Identity): { label: string; icon: ModelIcon } {
  const model = typeof source?.model === 'string' ? source.model.toLowerCase() : '';
  const family = /(?:^|[^a-z])(fable|opus|sonnet|haiku|mythos|claude|gemini|gpt|codex|o[134])(?=[^a-z]|$)/g;
  const tags = Array.from(model.matchAll(family), match => match[1]);
  const variant = tags.find(t => ['fable', 'opus', 'sonnet', 'haiku', 'mythos'].includes(t));
  if (variant) return { label: variant[0].toUpperCase() + variant.slice(1), icon: 'claude' };
  if (tags.includes('gemini')) return { label: 'Gemini', icon: 'gemini' };
  if (tags.includes('claude')) return { label: 'Claude', icon: 'claude' };
  if (tags.includes('gpt')) return { label: 'GPT', icon: 'codex' };
  if (tags.some(t => /^o[134]$/.test(t))) return { label: 'OpenAI', icon: 'codex' };
  if (tags.includes('codex')) return { label: 'Codex', icon: 'codex' };
  switch (source?.agent?.toLowerCase().replace(/[\s_-]/g, '')) {
    case 'claude': case 'claudecode': case 'anthropic': return { label: 'Claude', icon: 'claude' };
    case 'openai': case 'codex': return { label: 'Codex', icon: 'codex' };
    case 'google': case 'gemini': return { label: 'Gemini', icon: 'gemini' };
    case 'agy': case 'antigravity': return { label: 'Antigravity', icon: 'antigravity' };
    case 'openrouter': return { label: 'OpenRouter', icon: 'openrouter' };
    case 'opencode': return { label: 'OpenCode', icon: 'opencode' };
    case 'ollama': return { label: 'Ollama', icon: 'ollama' };
    default: return { label: 'Chat', icon: 'chat' };
  }
}
