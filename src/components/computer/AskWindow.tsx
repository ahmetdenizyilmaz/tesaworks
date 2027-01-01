import { useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { MessageCircleQuestion, MousePointerClick } from 'lucide-react';
import './askWindow.css';

export interface Asked {
  kind: 'request' | 'question';
  id: number;
  name: string;
  text: string;
  choices?: string[];
  window?: string;
  /** TesaWorks types the answer into this field; the agent is not told what it was. */
  field?: string;
  secret?: boolean;
}
type Reply = { kind: 'text'; text: string } | { kind: 'done' } | { kind: 'skipped' };

/** Permission for screen control, or something the agent in control needs to know. */
export function AskWindow({ asked }: { asked: Asked }) {
  const [text, setText] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const field = useRef<HTMLInputElement>(null);
  const request = asked.kind === 'request';
  const choices = asked.choices ?? [];

  const send = (command: string, args: Record<string, unknown>) => {
    if (busy) return;
    setBusy(true);
    setError('');
    invoke(command, args).catch(e => { setError(String(e)); setBusy(false); });
  };
  const allow = (yes: boolean) => send('computer_control_answer', { request: asked.id, allow: yes });
  const reply = (value: Reply) => send('computer_question_answer', { question: asked.id, reply: value });

  useEffect(() => {
    // The window opens without the keyboard; one click anywhere is enough to type.
    const ready = () => field.current?.focus();
    ready();
    window.addEventListener('focus', ready);
    return () => window.removeEventListener('focus', ready);
  }, []);

  return (
    <main className="ask-window" aria-label={request ? 'Computer control request' : 'Question from an agent'}
      onKeyDown={e => { if (e.key === 'Escape') { if (request) allow(false); else reply({ kind: 'skipped' }); } }}>
      <h1>
        {request ? <MousePointerClick size={18} aria-hidden="true" /> : <MessageCircleQuestion size={18} aria-hidden="true" />}
        <span>{request ? `Let ${asked.name} use your computer?` : `${asked.name} asks`}</span>
      </h1>
      <p className="ask-text">{asked.text}</p>
      {request && <p className="ask-note">It can see your screen, click and type until it finishes or you stop it. Press Esc twice quickly to take the computer back.</p>}
      {asked.field && <p className="ask-note">TesaWorks types your answer into “{asked.field}”{asked.window ? ` in ${asked.window}` : ''}. The agent is not told what you entered.</p>}
      {error && <p className="ask-error" role="alert">{error}</p>}
      {request ? (
        <div className="ask-buttons">
          <button type="button" className="btn btn-secondary" disabled={busy} onClick={() => allow(false)}>Don’t allow</button>
          <button type="button" className="btn btn-primary" disabled={busy} onClick={() => allow(true)}>Allow</button>
        </div>
      ) : (
        <form onSubmit={e => { e.preventDefault(); if (text.trim()) reply({ kind: 'text', text: asked.secret ? text : text.trim() }); }}>
          {choices.length > 0 && (
            <div className="ask-choices">
              {choices.map(choice => (
                <button key={choice} type="button" className="btn btn-secondary" disabled={busy} onClick={() => reply({ kind: 'text', text: choice })}>{choice}</button>
              ))}
            </div>
          )}
          <input ref={field} type={asked.secret ? 'password' : 'text'} value={text} onChange={e => setText(e.target.value)}
            aria-label={choices.length ? 'Another answer' : 'Your answer'} placeholder={choices.length ? 'Another answer' : 'Your answer'}
            autoComplete="off" spellCheck={false} maxLength={4000} />
          <div className="ask-buttons">
            <button type="button" className="ask-skip" disabled={busy} onClick={() => reply({ kind: 'skipped' })}>Skip</button>
            <button type="button" className="btn btn-secondary" disabled={busy} onClick={() => reply({ kind: 'done' })}>I did it in the app</button>
            <button type="submit" className="btn btn-primary" disabled={busy || !text.trim()}>{asked.field ? 'Enter it' : 'Send'}</button>
          </div>
        </form>
      )}
    </main>
  );
}
