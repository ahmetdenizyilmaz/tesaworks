import { MonitorPlay } from 'lucide-react';
import { openPreview } from '../../lib/preview';
import { usePreviewStore } from '../../store/previewStore';
import './preview.css';

/** An agent wants to show something. Nothing opens until the person says so. */
export function PreviewCard({ panelId }: { panelId: string }) {
  const offer = usePreviewStore(s => s.offers[panelId]);
  if (!offer) return null;
  const done = () => usePreviewStore.getState().offer(panelId, null);
  return (
    // The keyboard stays where it is: the person may be in the middle of typing.
    <div className="preview-card" role="status" onMouseDown={e => { e.preventDefault(); e.stopPropagation(); }} onPointerDown={e => e.stopPropagation()}>
      <MonitorPlay size={14} aria-hidden="true" />
      <span title={offer.target}><strong>{offer.name}</strong>{offer.title && offer.title !== offer.name ? ` · ${offer.title}` : ''}</span>
      <button type="button" onClick={() => { done(); openPreview(offer.target, { from: panelId }); }}>Open</button>
      <button type="button" className="preview-card-dismiss" onClick={done}>Dismiss</button>
    </div>
  );
}
