import { useEffect, useMemo, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { open as openExternal } from '@tauri-apps/plugin-shell';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import {
  ArrowLeft,
  BookOpen,
  Check,
  ChevronDown,
  ExternalLink,
  FileText,
  FolderOpen,
  PanelTop,
  Plus,
} from 'lucide-react';
import { TagEditor } from './BoardTags';
import { OPEN_UNREAD, useBoard, type BoardEntry } from './useBoard';
import { useBoardPanels } from './useBoardPanels';
import { goToPanel } from '../../lib/goToPanel';
import './board.css';

function Preview({ entry, close, open }: { entry: BoardEntry; close: () => void; open: () => void }) {
  const [body, setBody] = useState<string | null>(null),
    [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    invoke<string>('board_file', { id: entry.id, preview: true }).then(
      (text) => {
        if (active) setBody(text);
      },
      (e) => {
        if (active) setError(String(e));
      },
    );
    return () => {
      active = false;
    };
  }, [entry.id]);
  return (
    <section className="board-preview" aria-label="Markdown preview">
      <header>
        <button onClick={close}>
          <ArrowLeft size={15} /> Back
        </button>
        <button onClick={open}>
          <ExternalLink size={14} /> Open file
        </button>
      </header>
      <h3>{entry.title}</h3>
      <small>{entry.path}</small>
      {error ? (
        <p role="alert">{error}</p>
      ) : body === null ? (
        <p role="status">Loading document…</p>
      ) : (
        <article className="markdown-content">
          <ReactMarkdown
            remarkPlugins={[remarkGfm]}
            skipHtml
            components={{
              table: ({ children }) => (
                <div className="md-table-wrapper"><table className="md-table">{children}</table></div>
              ),
              blockquote: ({ children }) => <blockquote className="md-blockquote">{children}</blockquote>,
              img: ({ alt }) => <span>{alt}</span>,
              a: ({ href, children }) =>
                href && /^https?:\/\//i.test(href) ? (
                  <a
                    href={href}
                    className="md-link"
                    onClick={(event) => {
                      event.preventDefault();
                      void openExternal(href).catch((e) => setError(String(e)));
                    }}
                  >
                    {children}
                  </a>
                ) : (
                  <span>{children}</span>
                ),
            }}
          >
            {body}
          </ReactMarkdown>
        </article>
      )}
    </section>
  );
}

function PostedBy({ entry, panel, onLost }: {
  entry: BoardEntry; panel?: { id: string; name: string }; onLost: (message: string) => void;
}) {
  // The panel may have been renamed since it posted.
  const name = panel?.name ?? entry.sessionName;
  const label = name.toLowerCase().includes(entry.provider.toLowerCase()) ? name : name + ' · ' + entry.provider;
  if (!panel) return (
    <small className="board-source" title={label + ' (this panel is closed)'}><span>{label}</span></small>
  );
  return (
    <button
      className="board-source"
      aria-label={'Go to panel ' + name}
      title={'Go to ' + label}
      onClick={(event) => {
        if (!goToPanel(panel.id, event.currentTarget.ownerDocument)) onLost('This panel is no longer open.');
      }}
    >
      <PanelTop size={12} /><span>{label}</span>
    </button>
  );
}

export default function BoardView({ active = true }: { active?: boolean }) {
  const { board, error, refresh } = useBoard();
  const [tagId, setTagId] = useState<number | null>(null),
    [adding, setAdding] = useState(false);
  const [session, setSession] = useState(''),
    [openOnly, setOpenOnly] = useState(false);
  const [preview, setPreview] = useState<BoardEntry | null>(null),
    [actionError, setActionError] = useState('');
  const [pending, setPending] = useState<number[]>([]);
  const rows = useRef<HTMLDivElement>(null);
  const panelOf = useBoardPanels();
  const [revealId, setRevealId] = useState<number | null>(null);
  const unreadByTag = useMemo(() => {
    const counts = new Map<number, number>();
    for (const entry of board?.entries ?? []) {
      if (entry.unread) counts.set(entry.tagId, (counts.get(entry.tagId) ?? 0) + 1);
    }
    return counts;
  }, [board]);
  const tag = board?.tags.find((t) => t.id === tagId) ?? board?.tags[0];
  const opened = useRef(false);
  useEffect(() => {
    const reveal = () => {
      const latest = board?.entries.find(entry => entry.unread);
      if (!latest || adding) return;
      setPreview(null);
      setActionError('');
      setSession(current => current === latest.sessionKey ? current : '');
      if (latest.done) setOpenOnly(false);
      setTagId(latest.tagId);
      setRevealId(latest.id);
    };
    window.addEventListener(OPEN_UNREAD, reveal);
    return () => window.removeEventListener(OPEN_UNREAD, reveal);
  }, [board, adding]);
  useEffect(() => {
    if (!active || !board?.enabled) {
      opened.current = false;
      return;
    }
    if (opened.current) return;
    opened.current = true;
    // Open on the latest unread tag without changing tabs under the user
    // when an agent posts or the currently visible entries become read.
    if (!session && !preview && !adding) {
      const latest = board.entries.find(e => e.unread && (!openOnly || !e.done));
      setTagId(current => latest?.tagId ?? current ?? board.tags[0]?.id ?? null);
      if (latest) setRevealId(latest.id);
    }
  }, [active, board, session, preview, adding, openOnly]);
  const sessions = useMemo(() => {
    const names = new Map<string, string>();
    for (const e of board?.entries ?? [])
      if (!names.has(e.sessionKey)) names.set(e.sessionKey, e.sessionName + ' · ' + e.provider);
    const counts = new Map<string, number>();
    for (const label of names.values()) counts.set(label, (counts.get(label) ?? 0) + 1);
    return [...names]
      .map(([key, label]) => ({
        key,
        label: counts.get(label) === 1 ? label : label + ' · ' + key.slice(-8),
      }))
      .sort((a, b) => a.label.localeCompare(b.label));
  }, [board]);
  const scoped = (board?.entries ?? []).filter(
    (e) => (!session || e.sessionKey === session) && (!openOnly || !e.done),
  );
  const visible = scoped.filter((e) => e.tagId === tag?.id);
  useEffect(() => {
    if (!active || revealId === null) return;
    rows.current?.querySelector(`[data-unread-id="${revealId}"]`)?.scrollIntoView({ block: 'nearest' });
    setRevealId(null);
  }, [active, revealId]);
  useEffect(() => {
    const list = rows.current;
    if (!active || !list || !board?.enabled || preview || adding || !tagId || !unreadByTag.has(tagId)) return;
    const doc = list.ownerDocument;
    let disposed = false;
    const modal = '.dialog-overlay, [aria-modal="true"], dialog[open]';
    const hidden = () => doc.hidden || !!list.closest('[inert], [aria-hidden="true"]')
      || Array.from(doc.querySelectorAll(modal)).some(el => !el.contains(list) && el.getClientRects().length > 0);
    const observer = new IntersectionObserver(changes => {
      if (disposed || rows.current !== list || hidden()) return;
      // Acknowledge exactly the rows seen, never an entire snapshot. A new
      // post arriving between render and acknowledgement must stay unread.
      const ids = changes.filter(c => c.isIntersecting && c.intersectionRatio >= 0.1)
        .map(c => Number((c.target as HTMLElement).dataset.unreadId));
      if (ids.length) void invoke('board_mark_seen', { ids }).catch(e => setActionError(String(e)));
    }, { threshold: 0.1 });
    // Office View conceals the workspace without changing its geometry.
    // Recheck intersections when it or a minimized window becomes visible.
    const observe = () => {
      observer.disconnect();
      if (!hidden()) list.querySelectorAll('[data-unread-id]').forEach(row => observer.observe(row));
    };
    // Portals and app dialogs can obscure rows without affecting intersections.
    // Ignore ordinary child mutations (including terminal output).
    const visibility = new MutationObserver(changes => {
      for (const change of changes) {
        if (change.type === 'attributes' || [...change.addedNodes, ...change.removedNodes].some(
          node => node.nodeType === 1 && ((node as Element).matches(modal) || (node as Element).querySelector(modal))
        )) { observe(); break; }
      }
    });
    visibility.observe(doc.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['open', 'aria-modal'] });
    for (let parent = list.parentElement; parent && parent !== doc.body; parent = parent.parentElement) {
      visibility.observe(parent, { attributeFilter: ['inert', 'aria-hidden'] });
    }
    doc.addEventListener('visibilitychange', observe);
    observe();
    return () => {
      disposed = true;
      observer.disconnect();
      visibility.disconnect();
      doc.removeEventListener('visibilitychange', observe);
    };
  }, [active, board, unreadByTag, tagId, openOnly, session, preview, adding]);
  async function open(entry: BoardEntry) {
    setActionError('');
    try {
      await invoke('board_file', { id: entry.id, preview: false });
    } catch (e) {
      setActionError(String(e));
    }
  }
  async function toggle(entry: BoardEntry) {
    setActionError('');
    setPending((ids) => [...ids, entry.id]);
    try {
      await invoke('board_set_done', { id: entry.id, done: !entry.done });
      await refresh();
    } catch (e) {
      setActionError(String(e));
    } finally {
      setPending((ids) => ids.filter((id) => id !== entry.id));
    }
  }
  if (board && !board.enabled) {
    return <section className="agent-board board-empty" aria-label="Agent Board">
      <strong>Agent Board is off</strong>
      <p>Enable it in Settings → Agent Board to see your saved files and tabs.</p>
    </section>;
  }
  return (
    <section className="agent-board" aria-label="Agent Board">
      {(error || actionError) && (
        <p className="board-error" role="alert">
          {actionError || error}{' '}
          <button
            onClick={() => {
              setActionError('');
              void refresh();
            }}
          >
            Dismiss and refresh
          </button>
        </p>
      )}
      {preview ? (
        <Preview
          key={preview.id}
          entry={preview}
          close={() => {
            setPreview(null);
            setActionError('');
          }}
          open={() => void open(preview)}
        />
      ) : (
        <>
          <div className="board-tabs" role="group" aria-label="Board tabs">
            {board?.tags.map((t) => (
              <button
                key={t.id}
                aria-label={t.name}
                title={unreadByTag.has(t.id) ? t.name + ' · ' + unreadByTag.get(t.id) + ' unread' : t.name}
                aria-pressed={t.id === tag?.id}
                onClick={() => {
                  setTagId(t.id);
                  setAdding(false);
                  setActionError('');
                }}
              >
                {t.name}
                {unreadByTag.has(t.id) && <span className="board-tab-count" aria-hidden="true">{unreadByTag.get(t.id)}</span>}
              </button>
            ))}
            <button aria-label="Add board tab" title="Add board tab" onClick={() => setAdding((v) => !v)}>
              <Plus size={16} />
            </button>
          </div>
          {adding && (
            <TagEditor
              onCancel={() => setAdding(false)}
              onSaved={(id) => {
                setTagId(id);
                setAdding(false);
                void refresh();
              }}
            />
          )}
          {tag && (
            <details key={'guidelines-' + tag.id} className="board-info" open>
              <summary>
                <ChevronDown size={14} /> Posting guidelines
              </summary>
              <p>{tag.description}</p>
            </details>
          )}
          <div className="board-filters">
            <select
              aria-label="Filter by session"
              value={session}
              onChange={(e) => setSession(e.target.value)}
            >
              <option value="">All sessions</option>
              {sessions.map((s) => (
                <option key={s.key} value={s.key}>
                  {s.label}
                </option>
              ))}
            </select>
            <label>
              <input type="checkbox" checked={openOnly} onChange={(e) => setOpenOnly(e.target.checked)} />{' '}
              Open only
            </label>
          </div>
          <div className="board-rows" ref={rows} key={'rows-' + tag?.id}>
            {visible.map((entry) => (
              <article key={entry.id} data-unread-id={entry.unread ? entry.id : undefined}
                className={'board-row' + (entry.done ? ' is-done' : '')}>
                <FileText className="board-file-icon" size={18} />
                <div className="board-row-main">
                  <button
                    className="board-title"
                    aria-label={entry.title}
                    title={'Open ' + entry.path}
                    onClick={() => void open(entry)}
                  >
                    <span>{entry.title}</span>
                    <small className="board-path">{entry.path}</small>
                  </button>
                  {/\.(md|markdown)$/i.test(entry.path) && (
                    <button
                      className="board-read"
                      onClick={() => {
                        setPreview(entry);
                        setActionError('');
                      }}
                    >
                      <BookOpen size={13} /> Preview Markdown
                    </button>
                  )}
                </div>
                <div className="board-row-side">
                  <button
                    className="board-done"
                    aria-label={(entry.done ? 'Reopen ' : 'Mark done ') + entry.title}
                    aria-pressed={entry.done}
                    disabled={pending.includes(entry.id)}
                    onClick={() => void toggle(entry)}
                  >
                    <Check size={14} />
                    {entry.done ? 'Done' : 'Mark done'}
                  </button>
                  <PostedBy entry={entry} panel={panelOf(entry)} onLost={setActionError} />
                </div>
              </article>
            ))}
            {!visible.length && !error && (
              <div className="board-empty">
                <FolderOpen size={24} />
                <strong>
                  {!board ? 'Loading board…' : openOnly ? 'No open items' : 'No files here yet'}
                </strong>
                {board && (
                  <p>
                    {openOnly
                      ? 'Completed items are hidden by your filter.'
                      : session
                        ? 'This session has no files in this tab.'
                        : 'An agent can add a file here with the ' + (tag?.name ?? '') + ' tag.'}
                  </p>
                )}
              </div>
            )}
          </div>
        </>
      )}
    </section>
  );
}
