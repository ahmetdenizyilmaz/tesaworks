import { invoke } from '@tauri-apps/api/core';
import { useHeldMessages } from '../../lib/heldMessages';
import './heldMessages.css';

/** Shown over a terminal while messages from other panels wait for the person. */
export function HeldMessages({ instanceId }: { instanceId: string }) {
  const count = useHeldMessages(s => s.counts[instanceId] ?? 0);
  if (!count) return null;
  return (
    // Keep the keyboard in the terminal: the person is in the middle of typing.
    <div className="held-messages" role="status" onMouseDown={e => { e.preventDefault(); e.stopPropagation(); }}>
      <span title="It goes in by itself once your text is sent or cleared, or the open question is answered.">
        {count === 1 ? '1 message is' : `${count} messages are`} waiting for you to finish
      </span>
      <button
        type="button"
        title="Put the next message in now. If you have unsent text, both are sent together."
        onClick={() => void invoke('pty_deliver_now', { id: instanceId }).catch(err => console.error('Cannot deliver the waiting message:', err))}
      >
        Deliver now
      </button>
    </div>
  );
}
