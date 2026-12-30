import { useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { MousePointerClick } from 'lucide-react';
import { useComputerControl, watchComputerControl } from '../../store/computerControlStore';

/** Shown when an agent panel asks to control the computer. Nothing starts before Allow. */
export function ComputerControlDialog() {
  const request = useComputerControl(s => s.status?.request ?? null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(watchComputerControl, []);
  useEffect(() => { setError(''); setBusy(false); }, [request?.id]);
  if (!request) return null;
  const answer = (allow: boolean) => {
    if (busy) return;
    setBusy(true);
    invoke('computer_control_answer', { request: request.id, allow })
      .catch(e => { setError(String(e)); setBusy(false); });
  };
  return (
    <div className="dialog-overlay" style={{ zIndex: 3000 }}>
      <div className="dialog" role="dialog" aria-modal="true" aria-label="Computer control request" style={{ maxWidth: 460, padding: 20 }}
        onKeyDown={e => { if (e.key === 'Escape') { e.stopPropagation(); answer(false); } }}>
        <h2 style={{ display: 'flex', alignItems: 'center', gap: 8 }}><MousePointerClick size={18} /> Let {request.name} use your computer?</h2>
        <p style={{ fontSize: 13, lineHeight: 1.5, margin: '10px 0', overflowWrap: 'anywhere' }}>“{request.purpose}”</p>
        <p style={{ fontSize: 12, color: 'var(--text-secondary)', lineHeight: 1.5, marginBottom: 16 }}>
          It can see your screen, click and type in any open app until it finishes, you press Stop in the status bar,
          or it is idle for 5 minutes. Press Esc twice quickly to take the computer back at any time.
        </p>
        {error && <p role="alert" style={{ color: 'var(--error, #ff6b6b)', fontSize: 12 }}>{error}</p>}
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
          {/* Focus stays on the safe answer: someone may be typing when this appears. */}
          <button className="btn btn-secondary" autoFocus disabled={busy} onClick={() => answer(false)}>Don’t allow</button>
          <button className="btn btn-primary" disabled={busy} onClick={() => answer(true)}>Allow</button>
        </div>
      </div>
    </div>
  );
}
