import { Send, ShieldCheck, TriangleAlert } from 'lucide-react';
import { useLanStore } from '../../store/lanStore';

/** Who answered at the address that was typed. Nobody there has been asked yet. */
export function LanFoundComputer() {
  const found = useLanStore((s) => s.found);
  const answer = useLanStore((s) => s.answerFound);
  if (!found) return null;
  return (
    <div role="group" aria-label="Computer found" style={{ marginTop: 8, padding: 10, border: '1px solid var(--accent)', borderRadius: 7, fontSize: 12, lineHeight: 1.5 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
        <ShieldCheck size={14} color="var(--accent)" />
        <span><strong>{found.name}</strong> answered at {found.address}. Fingerprint <code>{found.fingerprint}</code></span>
      </div>
      {found.known === 'changed' && (
        <div role="alert" style={{ display: 'flex', gap: 6, marginTop: 6, color: 'var(--warning, #ffb454)' }}>
          <TriangleAlert size={14} style={{ flexShrink: 0, marginTop: 2 }} />
          This is not the computer you paired at this address before. Continue only if you expected that.
        </div>
      )}
      <div style={{ marginTop: 6, fontSize: 11, color: 'var(--text-secondary)' }}>
        Compare it with the fingerprint in Settings → Local Network on that computer. Once connected, its user can
        see your open panels and type into your terminals, as you can there.
      </div>
      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 8 }}>
        <button className="btn btn-secondary" onClick={() => answer(false)}>Cancel</button>
        <button className="btn btn-primary" onClick={() => answer(true)} style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          <Send size={13} /> It matches, send request
        </button>
      </div>
    </div>
  );
}
