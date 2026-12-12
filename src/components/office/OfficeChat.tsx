import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { ArrowDown, ChevronDown, MessageSquare, X } from 'lucide-react';
import { useChatStore } from '../../store/chatStore';
import { useCodexStore } from '../../store/codexStore';
import { useOpenCodeStore } from '../../store/opencodeStore';
import { useAntigravityStore } from '../../store/antigravityStore';
import { useLlmChatStore } from '../../store/llmChatStore';
import { useOfficeGameStore } from '../../store/officeGameStore';
import { officeProvider, PROVIDER_NAMES } from '../../lib/officeActivity';
import { historyItems } from '../../lib/codexReducer';
import { loadDeferredCodexHistory } from '../../lib/codexBridge';
import { stripForkPreamble } from '../../lib/forkTranscript';
import { ACTIVITY_LABELS, getProviderColor } from '../../engine/SpriteManager';
import { ChatMessage } from '../chat/ChatMessage';
import { MarkdownRenderer } from '../chat/MarkdownRenderer';
import { CodexItemView } from '../codex/CodexItemView';
import { OpenCodeMessageView } from '../opencode/OpenCodeMessageView';
import { AntigravityItemView } from '../antigravity/AntigravityItemView';
import { CharacterPortrait, WearablePicker } from './OfficeTeam';
import { OfficeComposer, OfficeExchanges, OfficeHuddle } from './OfficeTalk';
import { OfficeResources } from './OfficeResources';
import { PathCwdContext } from '../../lib/openPath';
import type { ClaudeInstance } from '../../types/instance';
import type { CodexItem, CodexThread } from '../../types/codex';
import type { OpenCodeSnapshot } from '../../types/opencode';
import type { AntigravitySnapshot } from '../../types/antigravity';
import { HibernatedPanel } from '../terminal/HibernatedPanel';
import { setPanelViewed, touchPanel } from '../../lib/panelActivityClock';

interface HistoryMessage { role: string; content: string; timestamp?: string | null }
interface History { claude?: HistoryMessage[]; codex?: CodexItem[]; opencode?: OpenCodeSnapshot; antigravity?: AntigravitySnapshot }

const HISTORY_PAGE_SIZE = 40;

const TranscriptMessage = memo(function TranscriptMessage({ role, text, provider }: { role: string; text: string; provider: string }) {
  return <article className={`msg msg--${role === 'user' ? 'user' : 'assistant'}`}>
    <div className={`msg-header${role === 'user' ? ' msg-header--user' : ''}`}><span className="msg-label">{role === 'user' ? 'You' : role === 'system' ? 'System' : provider}</span></div>
    <div className={`msg-body msg-body--${role === 'user' ? 'user' : 'assistant'}`}>
      {role === 'user' ? <p className="msg-user-text">{stripForkPreamble(text)}</p> : <MarkdownRenderer content={text} />}
    </div>
  </article>;
});

/** Observe the existing sessions. Opening this view never configures a provider,
 * starts a turn, mounts a second terminal, or registers a second stream consumer. */
type OfficeChatProps = { instance: ClaudeInstance; onClose: () => void; onOpen: (id: string) => void };
export function OfficeChat(props: OfficeChatProps) {
  const id = props.instance.id;
  useEffect(() => {
    setPanelViewed(id, true, 'office'); touchPanel(id);
    return () => setPanelViewed(id, false, 'office');
  }, [id]);
  return props.instance.hibernation?.sleeping
    ? <aside className="office-chat"><HibernatedPanel instanceId={id} onClose={props.onClose} /></aside>
    : <ActiveOfficeChat {...props} />;
}
function ActiveOfficeChat({ instance, onClose, onOpen }: OfficeChatProps) {
  const id = instance.id, provider = officeProvider(instance), providerName = PROVIDER_NAMES[provider] ?? provider;
  const claude = useChatStore(s => s.sessions.get(id));
  const codex = useCodexStore(s => s.sessions[id]);
  const opencode = useOpenCodeStore(s => s.sessions[id]);
  const antigravity = useAntigravityStore(s => s.sessions[id]);
  const llm = useLlmChatStore(s => s.conversations[id]);
  const worker = useOfficeGameStore(s => s.workers[id]);
  const profile = useOfficeGameStore(s => s.profiles[id]);
  const [history, setHistory] = useState<History>({});
  const [loading, setLoading] = useState(false);
  const [readError, setReadError] = useState('');
  const [following, setFollowing] = useState(true);
  // Null follows a small tail; an explicit index keeps older messages stable
  // while the user reads them, even when new messages arrive.
  const [historyStart, setHistoryStart] = useState<number | null>(null);
  const prependScroll = useRef<{ height: number; top: number } | null>(null);
  const follow = useRef(true), body = useRef<HTMLDivElement>(null), content = useRef<HTMLDivElement>(null);
  const isLlm = !!instance.config.llmConfig;
  const terminal = instance.config.panelView === 'terminal';
  const claudeHistory = !isLlm && provider === 'claude' && (terminal || !claude?.messages.length);
  const deferredCodex = !!codex?.historyDeferred;
  const codexHistory = !isLlm && provider === 'codex' && (deferredCodex || !codex?.items.length);
  const openCodeHistory = !isLlm && provider === 'opencode' && !opencode;
  const antigravityHistory = !isLlm && provider === 'antigravity' && !antigravity;
  const sid = instance.claudeSessionId, threadId = instance.codexThreadId, cwd = instance.config.cwd;
  const executable = instance.config.codex?.executablePath;
  const read = useCallback(async (): Promise<History> => {
    if (claudeHistory && sid) return { claude: await invoke<HistoryMessage[]>('session_load_history', { sessionId: sid, projectPath: cwd }) };
    if (codexHistory && threadId) {
      if (deferredCodex) { await loadDeferredCodexHistory(id); return {}; }
      const result = await invoke<{ thread: CodexThread }>('codex_read_thread', { threadId, executablePath: executable || null });
      return { codex: result?.thread ? historyItems(result.thread) : [] };
    }
    if (openCodeHistory) return { opencode: await invoke<OpenCodeSnapshot>('opencode_snapshot', { id, knownRevision: null }) };
    if (antigravityHistory) return { antigravity: (await invoke<AntigravitySnapshot | null>('antigravity_snapshot', { id, knownRevision: null })) ?? undefined };
    return {};
  }, [id, claudeHistory, codexHistory, deferredCodex, openCodeHistory, antigravityHistory, sid, threadId, cwd, executable]);
  const needsHistory = (claudeHistory && !!sid) || (codexHistory && !!threadId) || openCodeHistory || antigravityHistory;
  useEffect(() => {
    let active = true, timer: ReturnType<typeof setTimeout>;
    setHistory({}); setReadError(''); setLoading(needsHistory);
    if (!needsHistory) return;
    const poll = async () => {
      try { const data = await read(); if (active) { setHistory(data); setReadError(''); } }
      catch (e) { if (active) setReadError(`Could not load this conversation: ${String(e)}`); }
      finally { if (active) { setLoading(false); timer = setTimeout(() => void poll(), 2000); } }
    };
    void poll();
    return () => { active = false; clearTimeout(timer); };
  }, [read, needsHistory]);

  const scrollToLatest = useCallback(() => {
    follow.current = true; setFollowing(true);
    setHistoryStart(null);
    if (body.current) body.current.scrollTop = body.current.scrollHeight;
  }, []);
  // Content resizes as Markdown, tool results, and streaming messages arrive.
  useLayoutEffect(() => {
    const observer = new ResizeObserver(() => { if (follow.current && body.current) body.current.scrollTop = body.current.scrollHeight; });
    if (content.current) observer.observe(content.current);
    return () => observer.disconnect();
  }, []);

  const historicClaude = history.claude ?? instance.config.fork?.transcript ?? [];
  const claudeMessages = terminal ? [] : claude?.messages ?? [];
  const codexItems = codex?.items.length ? codex.items : history.codex ?? [];
  const openCodeSession = opencode ?? history.opencode;
  const antigravitySession = antigravity ?? history.antigravity;
  const count = isLlm ? llm?.messages.length ?? 0 : provider === 'codex' ? codexItems.length : provider === 'antigravity' ? antigravitySession?.items.length ?? 0 : provider === 'opencode' ? openCodeSession?.messages.length ?? 0 : claudeMessages.length || historicClaude.length;
  const start = Math.min(historyStart ?? Math.max(0, count - HISTORY_PAGE_SIZE), count);
  const showEarlier = () => {
    if (body.current) prependScroll.current = { height: body.current.scrollHeight, top: body.current.scrollTop };
    follow.current = false; setFollowing(false);
    setHistoryStart(Math.max(0, start - HISTORY_PAGE_SIZE));
  };
  useLayoutEffect(() => {
    const el = body.current;
    if (!el) return;
    if (prependScroll.current) {
      el.scrollTop = prependScroll.current.top + el.scrollHeight - prependScroll.current.height;
      prependScroll.current = null;
    } else if (follow.current) el.scrollTop = el.scrollHeight;
  }, [start, count]);
  const error = readError || (isLlm ? llm?.error : provider === 'codex' ? codex?.error : provider === 'antigravity' ? antigravitySession?.error : provider === 'opencode' ? openCodeSession?.error : claude?.error);
  const needsYou = worker?.activity === 'awaiting_permission';
  const busy = isLlm ? llm?.isStreaming : provider === 'codex' ? codex?.busy : provider === 'antigravity' ? antigravitySession?.busy : provider === 'opencode' ? openCodeSession && openCodeSession.status.type !== 'idle' : claude?.isStreaming;

  return <aside className="office-chat" aria-label={`Chat with ${instance.name}`}>
    <header className="office-chat-heading">
      <CharacterPortrait id={profile?.appearanceId ?? id} color={`#${getProviderColor(provider).toString(16).padStart(6, '0')}`} wearables={profile?.wearables} provider={provider} />
      <div><span className="office-eyebrow">AGENT CONVERSATION</span><h3>{instance.name}</h3><p>{providerName} · {instance.config.llmConfig?.model ?? instance.config.model}</p></div>
      <OfficeResources cwd={cwd} items={isLlm ? llm?.messages ?? [] : provider === 'codex' ? codexItems : provider === 'antigravity' ? antigravitySession?.items ?? [] : provider === 'opencode' ? openCodeSession?.messages ?? [] : claudeMessages.length ? claudeMessages : historicClaude} />
      <button aria-label="Close agent chat" title="Close chat (Esc)" onClick={onClose}><X size={18} /></button>
    </header>
    <details className="office-chat-profile">
      <summary><span className={`office-state-dot ${worker?.activity ?? 'unknown'}`} />{worker ? ACTIVITY_LABELS[worker.activity] : 'Offline'}<span>Agent details</span><ChevronDown size={13} /></summary>
      {worker?.task && <p>{worker.task}</p>}
      <div className="office-chat-stats">{profile?.tasks ?? 0} completed turns · {(profile?.coins ?? 0).toFixed(2)} coins earned</div>
      <WearablePicker panelId={id} name={instance.name} />
      <OfficeHuddle instance={instance} />
      <OfficeExchanges id={id} />
    </details>
    {error && <p className="office-chat-error" role="alert">{error}</p>}
    <PathCwdContext.Provider value={cwd}><div ref={body} className="office-chat-messages" role="region" aria-label="Agent conversation" tabIndex={0} onScroll={() => {
      const el = body.current!; follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 64; setFollowing(follow.current);
      if (!follow.current && historyStart === null) setHistoryStart(start);
    }}>
      <div ref={content}>
        {start > 0 && <button className="office-chat-earlier" onClick={showEarlier}>Show earlier messages <span>({start})</span></button>}
        {isLlm ? llm?.messages.slice(start).map(m => <TranscriptMessage key={m.id} role={m.role} text={m.content} provider={providerName} />)
          : provider === 'codex' ? codexItems.slice(start).map(item => <CodexItemView key={item.id} item={item} />)
          : provider === 'antigravity' ? antigravitySession?.items.slice(start).map(item => <AntigravityItemView key={item.id} item={item} />)
          : provider === 'opencode' ? openCodeSession?.messages.slice(start).map(message => <OpenCodeMessageView key={message.info.id} message={message} />)
          : claudeMessages.length ? claudeMessages.slice(start).map((message, i) => <ChatMessage key={message.id} message={message} isContinuation={i > 0 && message.role === 'assistant' && claudeMessages[start + i - 1]?.role === 'assistant'} isGroupEnd={claudeMessages[start + i + 1]?.role !== 'assistant'} />)
          : historicClaude.slice(start).map((m, i) => <TranscriptMessage key={start + i} role={m.role} text={m.content} provider={providerName} />)}
        {!count && <div className="office-chat-empty"><MessageSquare size={24} /><p>{loading ? 'Loading conversation…' : 'No messages to show yet.'}</p><small>{loading ? 'Reading this agent’s conversation.' : 'Open the full chat to start or resume this agent.'}</small></div>}
        {busy && <p className="office-chat-working" role="status"><span className="office-live-dot" />{providerName} is working…</p>}
      </div>
    </div></PathCwdContext.Provider>
    {!following && <button className="office-chat-latest" onClick={scrollToLatest}><ArrowDown size={13} />Latest messages</button>}
    {needsYou && <p className="office-chat-needs-you" role="status">This agent is waiting for your approval — open the full chat to answer.</p>}
    <OfficeComposer instance={instance} onOpen={onOpen} />
  </aside>;
}
