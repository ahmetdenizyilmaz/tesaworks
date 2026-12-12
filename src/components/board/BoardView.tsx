import { useEffect, useMemo, useState } from 'react';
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
  Plus,
} from 'lucide-react';
import { TagEditor } from './BoardTags';
import { useBoard, type BoardEntry } from './useBoard';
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

export default function BoardView() {
  const { board, error, refresh } = useBoard();
  const [tagId, setTagId] = useState<number | null>(null),
    [adding, setAdding] = useState(false);
  const [session, setSession] = useState(''),
    [openOnly, setOpenOnly] = useState(false);
  const [preview, setPreview] = useState<BoardEntry | null>(null),
    [actionError, setActionError] = useState('');
  const [pending, setPending] = useState<number[]>([]);
  const tag = board?.tags.find((t) => t.id === tagId) ?? board?.tags[0];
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
                aria-pressed={t.id === tag?.id}
                onClick={() => {
                  setTagId(t.id);
                  setAdding(false);
                  setActionError('');
                }}
              >
                {t.name}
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
            <details key={tag.id} className="board-info" open>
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
          <div className="board-rows">
            {visible.map((entry) => (
              <article key={entry.id} className={'board-row' + (entry.done ? ' is-done' : '')}>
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
                  <small className="board-source">
                    {entry.sessionName} · {entry.provider}
                  </small>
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
