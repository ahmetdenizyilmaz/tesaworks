import { useEffect } from 'react';
import { Server } from 'lucide-react';
import { useProcessStore } from '../../lib/processes';

const OPEN_REFRESH_MS = 2500;
const CLOSED_REFRESH_MS = 20_000;

export function ServersButton() {
  const open = useProcessStore(s => s.open);
  const count = useProcessStore(s => s.list.filter(p => p.kind === 'server').length);
  useEffect(() => {
    const refresh = () => { if (!document.hidden) void useProcessStore.getState().refresh(); };
    // Let startup finish before the first scan.
    const first = window.setTimeout(refresh, open ? 0 : 3000);
    const timer = window.setInterval(refresh, open ? OPEN_REFRESH_MS : CLOSED_REFRESH_MS);
    return () => { window.clearTimeout(first); window.clearInterval(timer); };
  }, [open]);
  return <button type="button" className="status-servers" aria-expanded={open} aria-controls="process-drawer"
    title="Servers and background processes started by panels"
    onClick={() => useProcessStore.getState().setOpen(!open)}>
    <Server size={13} aria-hidden="true" /><span>Servers</span><b>{count}</b>
  </button>;
}
