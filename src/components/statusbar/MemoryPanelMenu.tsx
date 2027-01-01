import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { LoaderCircle, Moon, X } from 'lucide-react';
import { hibernateUnusedPanels, panelRest, UNUSED_PANEL_MINUTES, type AwakeReason } from '../../lib/panelHibernation';
import { useInstanceStore } from '../../store/instanceStore';

const REASONS: [AwakeReason, string][] = [
  ['working', 'working'], ['question', 'with an open question'], ['draft', 'with unsent text'],
  ['message', 'with a waiting message'], ['planned', 'waiting for a planned task'], ['server', 'with a running server'],
  ['program', 'with a running program'], ['unclear', 'not clear if finished'], ['recent', 'used recently'],
];
/** Looking at all programs of the panels is not free. */
const REFRESH_MS = 5000;

export function MemoryPanelMenu({ anchor, memoryLabel, onClose }: {
  anchor: HTMLButtonElement; memoryLabel: string; onClose: () => void;
}) {
  const titleId = useId();
  const menu = useRef<HTMLDivElement>(null);
  const pending = useRef(false);
  const [rest, setRest] = useState<Awaited<ReturnType<typeof panelRest>>>();
  const count = rest?.ready.length ?? 0;
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [failed, setFailed] = useState(false);
  const [position, setPosition] = useState({ left: 8, bottom: 36, width: 300 });
  const ownerDocument = anchor.ownerDocument;
  const ownerWindow = ownerDocument.defaultView!;

  useLayoutEffect(() => {
    const place = () => {
      const rect = anchor.getBoundingClientRect();
      const width = Math.min(300, ownerWindow.innerWidth - 16);
      setPosition({ width, left: Math.max(8, Math.min(rect.left, ownerWindow.innerWidth - width - 8)),
        bottom: Math.max(8, ownerWindow.innerHeight - rect.top + 8) });
    };
    place();
    ownerWindow.addEventListener('resize', place);
    ownerDocument.addEventListener('scroll', place, true);
    return () => {
      ownerWindow.removeEventListener('resize', place);
      ownerDocument.removeEventListener('scroll', place, true);
    };
  }, [anchor, ownerDocument, ownerWindow]);

  useEffect(() => {
    menu.current?.focus();
    const dismiss = (event: PointerEvent) => {
      if (!menu.current?.contains(event.target as Node) && !anchor.contains(event.target as Node)) onClose();
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault(); event.stopPropagation();
      onClose(); anchor.focus();
    };
    let open = true, timer = 0;
    const look = async () => {
      const found = await panelRest().catch(() => undefined);
      if (!open) return;
      if (found) setRest(found);
      timer = ownerWindow.setTimeout(() => void look(), REFRESH_MS);
    };
    void look();
    ownerDocument.addEventListener('pointerdown', dismiss);
    ownerDocument.addEventListener('keydown', escape, true);
    return () => {
      open = false;
      ownerWindow.clearTimeout(timer);
      ownerDocument.removeEventListener('pointerdown', dismiss);
      ownerDocument.removeEventListener('keydown', escape, true);
    };
  }, [anchor, onClose, ownerDocument, ownerWindow]);

  const hibernate = async () => {
    if (pending.current) return;
    pending.current = true; setBusy(true); setMessage(''); setFailed(false);
    try {
      const result = await hibernateUnusedPanels();
      const parts = [result.hibernated
        ? `Hibernated ${result.hibernated} panel${result.hibernated === 1 ? '' : 's'}.`
        : result.failed ? '' : 'No unused panels were ready to hibernate.'];
      if (result.skipped) parts.push(`Skipped ${result.skipped} because their state changed.`);
      if (result.failed) parts.push(`${result.failed} could not hibernate. Please try again.`);
      setMessage(parts.filter(Boolean).join(' ')); setFailed(result.failed > 0);
    } catch {
      setMessage('Could not hibernate unused panels. Please try again.'); setFailed(true);
    } finally {
      const found = await panelRest().catch(() => undefined);
      if (found) setRest(found);
      pending.current = false; setBusy(false);
    }
  };
  const awake = REASONS.map(([reason, label]) => ({ reason, label,
    names: Object.keys(rest?.awake ?? {}).filter(id => rest!.awake[id] === reason)
      .map(id => useInstanceStore.getState().instances.get(id)?.name ?? 'Panel') })).filter(group => group.names.length);

  return createPortal(<div ref={menu} className="memory-panel-menu" role="dialog" tabIndex={-1}
    aria-labelledby={titleId} style={position}>
    <div className="memory-panel-menu-heading">
      <strong id={titleId}>Memory</strong>
      <button type="button" className="memory-panel-menu-close" aria-label="Close memory menu"
        onClick={() => { onClose(); anchor.focus(); }}><X size={14} /></button>
    </div>
    <div className="memory-panel-menu-usage">{memoryLabel}</div>
    <button type="button" className="memory-panel-hibernate" disabled={busy || count === 0} onClick={hibernate}>
      {busy ? <LoaderCircle size={16} className="memory-panel-spinner" /> : <Moon size={16} />}
      <span>{busy ? 'Hibernating…' : 'Hibernate unused panels'}</span>
      {!busy && count > 0 && <span className="memory-panel-count">{count}</span>}
    </button>
    <p>{!rest ? 'Looking at your panels…' : count > 0 ? `${count} panel${count === 1 ? '' : 's'} unused for ${UNUSED_PANEL_MINUTES}+ minutes.`
      : `No panels to hibernate after ${UNUSED_PANEL_MINUTES}+ minutes without use.`}</p>
    {awake.length > 0 && <div className="memory-panel-awake">
      <span>Staying awake:</span>
      <ul>{awake.map(group => <li key={group.reason} title={group.names.join('\n')}><strong>{group.names.length}</strong> {group.label}</li>)}</ul>
    </div>}
    <p className="memory-panel-menu-hint">Only time while TesaWorks is open counts.</p>
    {message && <div className={`memory-panel-result${failed ? ' is-error' : ''}`} role={failed ? 'alert' : 'status'}>{message}</div>}
  </div>, ownerDocument.body);
}
