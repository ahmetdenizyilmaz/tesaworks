import { useEffect, useMemo, useRef, useState } from 'react';
import { open as openExternal } from '@tauri-apps/plugin-shell';
import { ChevronLeft, ChevronRight, ExternalLink, MonitorPlay, PanelTop, RotateCw, Square, X } from 'lucide-react';
import { focusShortcutPanel } from '../../lib/panelShortcuts';
import { openPreview } from '../../lib/preview';
import {
  formatAge, formatMemory, groupProcesses, idleServers, processKey, processTitle, serverUrl, stopProcesses, useProcessStore,
  IDLE_SERVER_MINUTES, type ProcessInfo,
} from '../../lib/processes';
import './processes.css';

type Tab = 'servers' | 'all';

function status(p: ProcessInfo): string {
  if (p.tunnel) return 'Public tunnel';
  return p.connections ? `${p.connections} connected` : 'No connections';
}
/** Stopping these can break something that is not visible in this list. */
function warning(p: ProcessInfo): string | null {
  if (p.tunnel) return 'This tunnel may be making a local site public. Stopping it takes that site offline.';
  if (p.kind === 'tool') return 'An agent started this for itself. The agent may lose those tools until its panel restarts.';
  if (!p.knownOrigin) return 'TesaWorks cannot tell who started this. It may not belong to a panel.';
  return null;
}

export function ProcessDrawer({ onShowPanels }: { onShowPanels: () => void }) {
  const open = useProcessStore(s => s.open);
  return open ? <Drawer onShowPanels={onShowPanels} /> : null;
}

function Drawer({ onShowPanels }: { onShowPanels: () => void }) {
  const { list, loaded, error, setOpen } = useProcessStore();
  const [tab, setTab] = useState<Tab>('servers');
  const [selected, setSelected] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [stopping, setStopping] = useState<ReadonlySet<string>>(new Set());
  const [review, setReview] = useState<ReadonlySet<string> | null>(null);
  const [failures, setFailures] = useState<string[]>([]);
  const [previewRun, setPreviewRun] = useState(0);
  const root = useRef<HTMLElement>(null);

  const servers = useMemo(() => list.filter(p => p.kind === 'server'), [list]);
  const idle = useMemo(() => idleServers(list), [list]);
  const shown = review ? idle : tab === 'servers' ? servers : list;
  const groups = useMemo(() => groupProcesses(shown), [shown]);
  const ordered = groups.flatMap(g => g.items);
  const index = ordered.findIndex(p => processKey(p) === selected);
  const current = index >= 0 ? ordered[index] : null;
  const chosen = review ? idle.filter(p => review.has(processKey(p))) : [];

  useEffect(() => {
    root.current?.focus({ preventScroll: true });
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || !root.current?.contains(document.activeElement)) return;
      event.preventDefault(); event.stopPropagation();
      setOpen(false);
    };
    document.addEventListener('keydown', escape, true);
    return () => document.removeEventListener('keydown', escape, true);
  }, [setOpen]);

  const select = (p: ProcessInfo | undefined) => { if (p) { setSelected(processKey(p)); setConfirming(null); } };
  const step = (by: number) => {
    const next = ordered[(index + by + ordered.length) % ordered.length];
    select(next);
    if (next) root.current?.querySelector(`[data-process="${processKey(next)}"]`)?.scrollIntoView({ block: 'nearest' });
  };
  const stop = async (targets: ProcessInfo[]) => {
    const keys = targets.map(processKey);
    // Move on to the neighbour, so servers can be checked one after another.
    const next = ordered.slice(index + 1).concat(ordered.slice(0, Math.max(index, 0)).reverse()).find(p => !keys.includes(processKey(p)));
    setStopping(s => new Set([...s, ...keys])); setConfirming(null); setFailures([]);
    const failed = await stopProcesses(targets);
    setStopping(s => new Set([...s].filter(key => !keys.includes(key))));
    setFailures(failed);
    if (current && keys.includes(processKey(current)) && !failed.length) setSelected(next ? processKey(next) : null);
  };
  const requestStop = (p: ProcessInfo) => {
    if (warning(p) && confirming !== processKey(p)) { select(p); setConfirming(processKey(p)); return; }
    void stop([p]);
  };
  const goToPanel = (id: string) => { onShowPanels(); if (focusShortcutPanel(id)) setOpen(false); };
  const url = current && current.kind === 'server' ? serverUrl(current) : null;
  const currentPanel = current && groups.find(g => g.items.includes(current));
  const switchTab = (next: Tab) => { setTab(next); setReview(null); setConfirming(null); };

  return <section ref={root} id="process-drawer" className="process-drawer" tabIndex={-1} aria-label="Servers and background processes">
    <header className="process-head">
      <div role="tablist" aria-label="Process list">
        <button type="button" role="tab" aria-selected={tab === 'servers'} onClick={() => switchTab('servers')}>Servers <b>{servers.length}</b></button>
        <button type="button" role="tab" aria-selected={tab === 'all'} onClick={() => switchTab('all')}>
          All processes <b>{list.length}</b> <i>{formatMemory(list.reduce((sum, p) => sum + p.memory, 0))}</i></button>
      </div>
      <span className="process-spacer" />
      {review ? <>
        <span className="process-hint">Nothing is connected to these now and they have run for {IDLE_SERVER_MINUTES}+ minutes. Untick any you still need.</span>
        <button type="button" onClick={() => setReview(null)}>Cancel</button>
        <button type="button" className="process-danger" disabled={!chosen.length}
          onClick={() => { setReview(null); void stop(chosen); }}>Stop {chosen.length} server{chosen.length === 1 ? '' : 's'}</button>
      </> : tab === 'servers' && <button type="button" disabled={!idle.length}
        onClick={() => { setReview(new Set(idle.map(processKey))); setConfirming(null); }}>Stop idle servers…</button>}
      <button type="button" className="process-icon" aria-label="Close" onClick={() => setOpen(false)}><X size={16} /></button>
    </header>
    {(error || failures.length > 0) && <div className="process-error" role="alert">{error ? `Could not list processes: ${error}` : failures.join(' ')}</div>}
    <div className="process-body">
      <div className="process-list" onKeyDown={event => {
        if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
        event.preventDefault(); step(event.key === 'ArrowDown' ? 1 : -1);
      }}>
        {groups.map(group => <div key={group.id} className="process-group">
          <h4><span>{group.name}</span><em>{formatMemory(group.memory)}</em></h4>
          {group.items.map(p => {
            const key = processKey(p), busy = stopping.has(key);
            return <div key={key} className={`process-row${key === selected ? ' is-selected' : ''}`} data-process={key}
              style={tab === 'all' && !review ? { paddingLeft: 12 + Math.min(p.depth, 6) * 14 } : undefined}>
              {review && <input type="checkbox" aria-label={`Stop ${processTitle(p)}`} checked={review.has(key)} onChange={() => {
                const next = new Set(review); if (!next.delete(key)) next.add(key); setReview(next);
              }} />}
              <button type="button" className="process-select" aria-pressed={key === selected} onClick={() => select(p)}>
                {p.ports.length > 0 && p.kind === 'server' && <span className="process-port">{p.ports[0].port}</span>}
                <span className="process-name">{processTitle(p)}</span>
                <span className="process-command">{p.command || p.name}</span>
              </button>
              <span className="process-meta">
                {p.kind === 'server' && <span className={p.tunnel ? 'is-tunnel' : p.connections ? 'is-connected' : ''}>{status(p)}</span>}
                {p.kind === 'agent' && <span>Agent</span>}
                {p.kind === 'tool' && <span>Agent tool</span>}
                <span>{formatAge(p.started)}</span><span>{formatMemory(p.memory)}</span>
              </span>
              {!review && (p.kind === 'agent' ? <span className="process-stop-space" />
                : <button type="button" className="process-stop" disabled={busy} aria-label={`Stop ${processTitle(p)}${p.ports[0] ? ` on port ${p.ports[0].port}` : ''}`}
                  onClick={() => requestStop(p)}>{busy ? 'Stopping…' : 'Stop'}</button>)}
            </div>;
          })}
        </div>)}
        {!ordered.length && <p className="process-empty">{!loaded ? 'Looking for processes…'
          : tab === 'servers' ? 'No panel has a server running.' : 'No background processes.'}</p>}
      </div>
      <div className="process-detail">
        {!current ? <p className="process-empty">{ordered.length ? 'Select one to see what it is.' : ''}</p> : <>
          <div className="process-detail-head">
            <button type="button" className="process-icon" aria-label="Previous" onClick={() => step(-1)}><ChevronLeft size={16} /></button>
            <span className="process-position">{index + 1} / {ordered.length}</span>
            <button type="button" className="process-icon" aria-label="Next" onClick={() => step(1)}><ChevronRight size={16} /></button>
            <strong>{processTitle(current)}</strong>
            <span className="process-spacer" />
            {url && <button type="button" className="process-icon" aria-label="Reload preview" onClick={() => setPreviewRun(n => n + 1)}><RotateCw size={14} /></button>}
            {url && <button type="button" onClick={() => { onShowPanels(); if (openPreview(url)) setOpen(false); }}><MonitorPlay size={13} />Open in Preview</button>}
            {url && <button type="button" onClick={() => void openExternal(url).catch(e => setFailures([String(e)]))}><ExternalLink size={13} />Open in browser</button>}
            {currentPanel?.panelId && <button type="button" onClick={() => goToPanel(currentPanel.panelId!)}><PanelTop size={13} />Go to panel</button>}
            {current.kind !== 'agent' && <button type="button" className="process-danger" disabled={stopping.has(selected!)} onClick={() => requestStop(current)}>
              <Square size={11} />{confirming === selected ? 'Stop anyway' : 'Stop'}</button>}
          </div>
          {confirming === selected && <div className="process-warning" role="alert">{warning(current)}</div>}
          <dl>
            {current.ports.length > 0 && <><dt>Address</dt><dd>{url ?? current.ports.map(l => l.port).join(', ')} · {status(current)}</dd></>}
            <dt>Panel</dt><dd>{currentPanel?.name}{current.detached ? ' · its parent has exited, so closing a panel will not stop it' : ''}</dd>
            {current.cwd && <><dt>Folder</dt><dd>{current.cwd}</dd></>}
            <dt>Command</dt><dd><code>{current.command || current.name}</code></dd>
            <dt>Process</dt><dd>{current.name} · PID {current.pid} · {formatAge(current.started)} · {formatMemory(current.memory)}</dd>
          </dl>
          {current.kind === 'agent' && <p className="process-note">This runs a panel or an agent. Close the panel to stop it.</p>}
          {/* An opaque origin: a previewed page gets no access to TesaWorks. */}
          {url && <iframe key={`${selected}:${previewRun}`} src={url} title={`Preview of ${processTitle(current)}`} sandbox="allow-scripts allow-forms" referrerPolicy="no-referrer" />}
        </>}
      </div>
    </div>
  </section>;
}
