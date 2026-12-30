import { invoke } from '@tauri-apps/api/core';
import { MousePointerClick } from 'lucide-react';
import { useComputerControl } from '../../store/computerControlStore';

/** Who controls the computer right now, with a way to stop it. */
export function ComputerControlBadge() {
  const holder = useComputerControl(s => s.status?.holder ?? null);
  if (!holder) return null;
  return (
    <span className="status-computer" role="status" title={holder.purpose}>
      <MousePointerClick size={13} aria-hidden="true" />
      <span>{holder.name} controls the computer</span>
      <button type="button" onClick={() => void invoke('computer_control_stop').catch(console.error)}>Stop</button>
    </span>
  );
}
