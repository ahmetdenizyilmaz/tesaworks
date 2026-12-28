import type { TabDrop } from '../../lib/tabDrop';

/** Shows where a dragged tab will land. Folders highlight instead. */
export function TabDropMarker({ drop }: { drop: TabDrop | null }) {
  if (!drop || drop.place === 'into') return null;
  return <div data-tab-drop-marker={drop.place} style={{
    position: 'fixed', left: drop.left, top: drop.top, width: 3, height: drop.height,
    borderRadius: 2, background: 'var(--accent)', pointerEvents: 'none', zIndex: 1000,
  }} />;
}
