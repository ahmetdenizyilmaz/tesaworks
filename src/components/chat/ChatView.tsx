import React, { useState, useEffect, useLayoutEffect, useRef, useCallback, useMemo } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { useVirtualizer } from '@tanstack/react-virtual';
import { useInstanceStore } from '../../store/instanceStore';
import { useStreamJson } from '../../hooks/useStreamJson';
import { useFollowEnd } from '../../hooks/useFollowEnd';
import { useCheckpointStore } from '../../store/checkpointStore';
import { usePanelLayout } from '../windows/PanelWindowContext';
import { useChatStore } from '../../store/chatStore';
import { ChatMessage } from './ChatMessage';
import { ChatInput } from './ChatInput';
import { ControlRequestArea } from './ControlRequestArea';
import { isUserMessage } from '../../types/stream';
import { buildRoutingEnv } from '../../lib/routingEnv';
import { ClaudeIcon } from '../icons/ProviderIcons';
import type { SessionInfo } from '../../types/session';
import { ForkNotice } from './ForkNotice';
import { takeForkOpeningMessage } from '../../lib/forkActions';
import { submitToClaude } from '../../lib/claudeChat';

// ---- Constants ----

// ---- Component ----

interface ChatViewProps {
  instanceId: string;
  isVisible: boolean;
}

const ChatView: React.FC<ChatViewProps> = ({ instanceId, isVisible }) => {
  const useLayoutStore = usePanelLayout();
  const instance = useInstanceStore((s) => s.instances.get(instanceId));
  const accentColor = instance?.color ?? '#4a9eff';
  const projectDir = instance?.config?.cwd ?? '';
  const claudeSessionId = instance?.claudeSessionId;
  const { autoCheckpoint, createCheckpoint } = useCheckpointStore();

  // Focus tracking — hide input in unfocused panels when multiple panels exist
  const focusedId = useLayoutStore((s) => s.focusedId);
  const tabCount = useLayoutStore((s) => s.tabOrder.length);
  const isFocused = tabCount <= 1 || focusedId === instanceId;

  // Stream-JSON pipeline
  const {
    messages,
    isStreaming,
    controlRequests,
    systemInfo,
    error,
    spawn,
    respondControl,
    interrupt,
  } = useStreamJson(instanceId);
  const stopping = useChatStore((s) => s.sessions.get(instanceId)?.stopping ?? false);

  // ---- State ----
  const [isReady, setIsReady] = useState(false);
  const [showScrollBtn, setShowScrollBtn] = useState(false);
  const [showScrollTopBtn, setShowScrollTopBtn] = useState(false);
  const [spawnAttempted, setSpawnAttempted] = useState(false);

  // ---- Refs ----
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const { follow, onScroll: followScroll, hands } = useFollowEnd(containerRef);
  const didInitialScrollRef = useRef(false);
  const autoCheckpointRef = useRef(autoCheckpoint);
  const prevStreamingRef = useRef(false);
  autoCheckpointRef.current = autoCheckpoint;

  const SCROLL_THRESHOLD = 150;

  // ---- Register config with the persistent-process pipeline ----
  // stream_configure is idempotent and never touches a running process, so a
  // remount (e.g. group move) is safe — the transcript and process survive.
  useEffect(() => {
    if (spawnAttempted) return;

    // If no project dir, mark ready immediately so user can still see the input
    if (!projectDir) {
      setIsReady(true);
      return;
    }

    setSpawnAttempted(true);

    const model = instance?.config?.model;
    const systemPrompt = instance?.config?.systemPrompt;

    buildRoutingEnv(instance?.config?.routing, projectDir)
      .then((env) =>
        spawn(projectDir, {
          model: model || undefined,
          systemPrompt: systemPrompt || undefined,
          sessionId: claudeSessionId || undefined,
          permissionMode: instance?.config?.permissionMode || undefined,
          allowedTools: instance?.config?.allowedTools,
          claudeTools: instance?.config?.claudeTools,
          dangerouslySkipPermissions: instance?.config?.dangerouslySkipPermissions ?? false,
          env,
        }),
      )
      .then(() => setIsReady(true))
      .catch((err) => {
        console.error(`[ChatView ${instanceId}] configure failed:`, err);
        setIsReady(true); // Still allow input even on failure
      });
  }, [instanceId, projectDir, claudeSessionId, instance, spawn, spawnAttempted]);

  // ---- Capture the session id from every init event ----
  useEffect(() => {
    if (systemInfo?.subtype === 'init') {
      setIsReady(true);
      // The chat process is alive — reflect it in the status badge (the
      // terminal path sets this on PTY spawn, but chat-only panels never
      // spawn a PTY anymore)
      const inst = useInstanceStore.getState().instances.get(instanceId);
      if (inst && inst.status !== 'running') {
        useInstanceStore.getState().setStatus(instanceId, 'running');
      }
      const sid = systemInfo.session_id;
      if (sid) {
        const cur = useInstanceStore.getState().instances.get(instanceId)?.claudeSessionId;
        if (cur !== sid) {
          useInstanceStore.getState().setClaudeSessionId(instanceId, sid);
        }
      }
    }
  }, [systemInfo, instanceId]);


  // ---- Auto-checkpoint after response completion ----
  useEffect(() => {
    // Trigger checkpoint when streaming stops (was streaming, now isn't)
    if (prevStreamingRef.current && !isStreaming && autoCheckpointRef.current) {
      const snapshot = JSON.stringify(
        messages.map((m) => {
          if ('blocks' in m) {
            return { role: m.role, blocks: m.blocks.map((b) => b.type === 'text' ? b.text : b.type) };
          }
          return { role: m.role, text: 'text' in m ? m.text : '' };
        })
      );
      const label = `Auto: ${messages.length} messages`;
      createCheckpoint(instanceId, claudeSessionId ?? '', label, snapshot).catch(() => {});
    }
    prevStreamingRef.current = isStreaming;
  }, [isStreaming, messages, instanceId, claudeSessionId, createCheckpoint]);

  // ---- Restore the visible transcript from the session file on reopen ----
  // The workspace restore brings back the panel + session id; the CLI resumes
  // the conversation context — this brings back the chat the user can SEE.
  useEffect(() => {
    if (!claudeSessionId || !projectDir) return;
    const session = useChatStore.getState().sessions.get(instanceId);
    if (session && session.messages.length > 0) return;
    let mounted = true;
    invoke<Array<{ role: string; content: string; timestamp?: string | null }>>('session_load_history', {
      sessionId: claudeSessionId,
      projectPath: projectDir,
    })
      .then((items) => {
        if (!mounted || !items || items.length === 0) return;
        useChatStore.getState().seedHistory(instanceId, items);
      })
      .catch(() => {
        // No session file yet (fresh session) — nothing to restore
      });
    return () => { mounted = false; };
  }, [instanceId, claudeSessionId, projectDir]);

  // A forked panel that was reloaded before its first send has no session file
  // yet; repaint the inherited conversation from the instance config.
  const forkTranscript = instance?.config?.fork?.transcript;
  useEffect(() => {
    if (!forkTranscript?.length || claudeSessionId) return;
    const session = useChatStore.getState().sessions.get(instanceId);
    if (session && session.messages.length > 0) return;
    useChatStore.getState().seedHistory(instanceId, forkTranscript);
  }, [instanceId, forkTranscript, claudeSessionId]);

  // A forked panel's opening message goes out once the panel is ready and its
  // inherited history is on screen, so the reply lands under the old turns.
  const forkOpening = instance?.config?.fork?.openingMessage;
  useEffect(() => {
    if (!forkOpening || !isReady || isStreaming) return;
    const seeded = useChatStore.getState().sessions.get(instanceId)?.messages.length ?? 0;
    if (seeded === 0 && claudeSessionId) return; // history still loading from disk
    const text = takeForkOpeningMessage(instanceId);
    if (text) submitToClaude(instanceId, text);
  }, [forkOpening, isReady, isStreaming, messages.length, claudeSessionId, instanceId]);

  // A chat panel learns its session id from the CLI's own system/init event,
  // which is authoritative. The scan that used to run here — adopt the newest
  // session file in this directory — guessed wrong whenever two panels shared
  // a folder or Claude Code had been run there outside the app, which is how
  // panels came back showing each other's conversations.

  // ---- Virtualizer for very large message lists ----
  // Threshold raised to 500: tool_use messages create many small messages
  // and the virtualizer's absolute positioning causes overlapping at lower counts.
  const useVirtual = messages.length > 500;

  // ---- Auto-scroll ----
  useEffect(() => {
    if (messages.length === 0) return;
    if (!didInitialScrollRef.current) {
      didInitialScrollRef.current = true;
      requestAnimationFrame(() => {
        messagesEndRef.current?.scrollIntoView({ behavior: 'instant' as ScrollBehavior });
      });
      return;
    }
    // What the person just sent is always shown.
    if (isUserMessage(messages[messages.length - 1])) follow.current = true;
    if (follow.current) { if (!useVirtual) messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' }); }
    // New text moves the end away without a scroll event.
    else if (containerRef.current) setShowScrollBtn(containerRef.current.scrollHeight - containerRef.current.scrollTop - containerRef.current.clientHeight > SCROLL_THRESHOLD);
  }, [messages, follow, useVirtual]);

  const handleScroll = useCallback(() => {
    const c = containerRef.current;
    if (!c) return;
    followScroll();
    const distFromBottom = c.scrollHeight - c.scrollTop - c.clientHeight;
    setShowScrollBtn(distFromBottom > SCROLL_THRESHOLD);
    setShowScrollTopBtn(c.scrollTop > SCROLL_THRESHOLD);
  }, [followScroll]);

  // ---- Keyboard scroll shortcuts ----
  const handleKeyDown = useCallback((e: React.KeyboardEvent) => {
    const c = containerRef.current;
    if (!c) return;
    const pageSize = c.clientHeight * 0.85;

    switch (e.key) {
      case 'PageDown':
        e.preventDefault();
        c.scrollBy({ top: pageSize, behavior: 'smooth' });
        break;
      case 'PageUp':
        e.preventDefault();
        c.scrollBy({ top: -pageSize, behavior: 'smooth' });
        break;
      case 'Home':
        if (e.ctrlKey) {
          e.preventDefault();
          c.scrollTo({ top: 0, behavior: 'smooth' });
        }
        break;
      case 'End':
        if (e.ctrlKey) {
          e.preventDefault();
          c.scrollTo({ top: c.scrollHeight, behavior: 'smooth' });
        }
        break;
    }
  }, []);

  // Stream exit is handled by useStreamJson (sets isStreaming=false)

  // ---- Detect consecutive assistant message groups ----
  // isContinuation[i] = true if messages[i] is an assistant message preceded by another assistant
  // isGroupEnd[i] = true if messages[i] is the last assistant message before a non-assistant one
  const groupFlags = useMemo(() => {
    const flags: { isContinuation: boolean; isGroupEnd: boolean }[] = [];
    for (let i = 0; i < messages.length; i++) {
      const isAssistant = !isUserMessage(messages[i]);
      const prevIsAssistant = i > 0 && !isUserMessage(messages[i - 1]);
      const nextIsAssistant = i + 1 < messages.length && !isUserMessage(messages[i + 1]);
      flags.push({
        isContinuation: isAssistant && prevIsAssistant,
        isGroupEnd: isAssistant && !nextIsAssistant,
      });
    }
    return flags;
  }, [messages]);

  const virtualizer = useVirtualizer({
    count: messages.length,
    getScrollElement: () => containerRef.current,
    estimateSize: () => 300,
    overscan: 20,
    enabled: useVirtual,
  });

  // The real heights are only known once a message is drawn, so the end moves
  // a few times until the last one is on screen.
  const virtualHeight = useVirtual ? virtualizer.getTotalSize() : 0;
  useLayoutEffect(() => {
    const el = containerRef.current;
    if (virtualHeight && el && follow.current) el.scrollTop = el.scrollHeight;
  }, [virtualHeight, messages.length, follow]);

  // ---- Render ----
  return (
    <div className="chat-view">
      <div className="chat-messages" ref={containerRef} {...hands} onScroll={handleScroll} onKeyDown={handleKeyDown} tabIndex={0}>
        {/* Waiting for stream init */}
        {!isReady && messages.length === 0 && (
          <div className="chat-empty-state">
            <div className="chat-empty-icon" style={{ color: accentColor }}>
              <ClaudeIcon size={36} />
            </div>
            <div className="chat-empty-title">Starting Claude...</div>
            <div className="chat-empty-subtitle">Waiting for Claude Code to initialize</div>
          </div>
        )}

        {/* Ready, no messages */}
        {isReady && messages.length === 0 && !error && (
          <div className="chat-empty-state">
            <div className="chat-empty-icon chat-empty-icon--ready" style={{ color: accentColor }}>
              <ClaudeIcon size={36} />
            </div>
            {projectDir ? (
              <>
                <div className="chat-empty-title">Claude is ready</div>
                <div className="chat-empty-subtitle">
                  Type a message &middot; Paste images with Ctrl+V
                </div>
              </>
            ) : (
              <>
                <div className="chat-empty-title">No project selected</div>
                <div className="chat-empty-subtitle">
                  Select a project from the sidebar to start chatting with Claude
                </div>
              </>
            )}
          </div>
        )}

        {/* Error display \u2014 dismissible; also auto-cleared on the next send */}
        {error && (
          <div className="chat-error-banner">
            <span className="chat-error-icon">{'\u26A0'}</span>
            <span>{error}</span>
            <button
              className="chat-error-dismiss"
              title="Dismiss"
              onClick={() => useChatStore.getState().clearError(instanceId)}
            >
              {'\u00D7'}
            </button>
          </div>
        )}

        {/* Messages - virtualized for large lists, regular for small */}
        {useVirtual ? (
          <div
            style={{
              height: virtualizer.getTotalSize(),
              // A column would squeeze it to the few messages that are drawn.
              flexShrink: 0,
              width: '100%',
              position: 'relative',
            }}
          >
            {virtualizer.getVirtualItems().map((virtualRow) => {
              const msg = messages[virtualRow.index];
              const flags = groupFlags[virtualRow.index];
              return (
                <div
                  key={msg.id}
                  data-index={virtualRow.index}
                  ref={virtualizer.measureElement}
                  style={{
                    position: 'absolute',
                    top: 0,
                    left: 0,
                    width: '100%',
                    transform: `translateY(${virtualRow.start}px)`,
                  }}
                >
                  <ChatMessage
                    message={msg}
                    isLast={virtualRow.index === messages.length - 1}
                    isContinuation={flags?.isContinuation}
                    isGroupEnd={flags?.isGroupEnd}
                  />
                </div>
              );
            })}
          </div>
        ) : (
          messages.map((msg, i) => (
            <ChatMessage
              key={msg.id}
              message={msg}
              isLast={i === messages.length - 1}
              isContinuation={groupFlags[i]?.isContinuation}
              isGroupEnd={groupFlags[i]?.isGroupEnd}
            />
          ))
        )}

        {/* Interactive control requests: permissions, questions, plan approval */}
        <ControlRequestArea
          instanceId={instanceId}
          requests={controlRequests}
          respond={respondControl}
        />

        {/* Thinking/streaming indicator */}
        {isStreaming && controlRequests.length === 0 && (
          <div className="chat-thinking-indicator">
            <div className="chat-thinking-dot" />
            <span>Claude is thinking...</span>
          </div>
        )}

        <div ref={messagesEndRef} />
      </div>

      {/* Scroll navigation buttons */}
      <div className="scroll-nav-buttons">
        {showScrollTopBtn && (
          <button
            className="scroll-nav-btn scroll-to-top-btn"
            onClick={() => {
              follow.current = false;
              if (useVirtual) {
                virtualizer.scrollToIndex(0, { align: 'start' });
              } else {
                containerRef.current?.scrollTo({ top: 0, behavior: 'smooth' });
              }
            }}
            title="Scroll to top (Ctrl+Home)"
          >
            <svg width="14" height="14" viewBox="0 0 14 14" fill="none">
              <path d="M2 9L7 4L12 9" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
            </svg>
          </button>
        )}
        {showScrollBtn && (
          <button
            className="scroll-nav-btn scroll-to-bottom-btn"
            onClick={() => {
              follow.current = true;
              if (useVirtual) {
                containerRef.current?.scrollTo({ top: containerRef.current.scrollHeight });
              } else {
                messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
              }
            }}
            title="Scroll to bottom (Ctrl+End)"
          >
            <svg width="14" height="14" viewBox="0 0 14 14" fill="none">
              <path d="M2 5L7 10L12 5" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
            </svg>
          </button>
        )}
      </div>

      <ForkNotice instanceId={instanceId} />
      {/* Chat input — hidden in unfocused panels */}
      {isFocused && (
        <ChatInput
          instanceId={instanceId}
          isReady={isReady}
          isStreaming={isStreaming}
          stopping={stopping}
          onStop={() => void interrupt()}
        />
      )}
    </div>
  );
};

export { ChatView };
export default ChatView;
