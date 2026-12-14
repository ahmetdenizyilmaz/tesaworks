import { useEffect, useId, useState, type ReactNode } from 'react';
import './sidebar-drawer.css';

export const SIDEBAR_RAIL_WIDTH = 40;
const WIDTH_KEY = 'tesaworks.sidebar.width';
const DEFAULT_WIDTH = 280;

function savedWidth() {
  try {
    const width = Number(localStorage.getItem(WIDTH_KEY));
    if (Number.isFinite(width) && width > 0) return width;
  } catch { /* Storage can be unavailable in private windows. */ }
  return DEFAULT_WIDTH;
}

// Leave at least a quarter of the space beside the icon rail for panels.
function maxWidth() {
  return Math.floor(Math.max(0, window.innerWidth - SIDEBAR_RAIL_WIDTH) * 0.75);
}

export function SidebarDrawer({ children }: { children: ReactNode }) {
  const id = useId();
  const [preferred, setPreferred] = useState(savedWidth);
  const [max, setMax] = useState(maxWidth);
  const min = Math.min(220, max);
  const [drag, setDrag] = useState<{ pointerId: number; offset: number; width: number } | null>(null);
  const clamp = (value: number) => Math.min(max, Math.max(min, Math.round(value)));
  const width = clamp(drag?.width ?? preferred);

  useEffect(() => {
    const resize = () => setMax(maxWidth());
    const cancel = () => setDrag(null);
    window.addEventListener('resize', resize);
    window.addEventListener('blur', cancel);
    return () => {
      window.removeEventListener('resize', resize);
      window.removeEventListener('blur', cancel);
    };
  }, []);

  // Only an explicit change replaces the preference. Shrinking the window
  // temporarily constrains the drawer without losing its original width.
  function save(value: number) {
    setPreferred(value);
    try { localStorage.setItem(WIDTH_KEY, String(value)); } catch { /* Keep the in-memory value. */ }
  }

  return (
    <div className="sidebar-drawer" style={{ width }}>
      <div className="sidebar-drawer-content" id={id}>{children}</div>
      <div
        className="sidebar-divider"
        role="separator"
        tabIndex={0}
        aria-controls={id}
        aria-label="Resize sidebar"
        aria-orientation="vertical"
        aria-valuemin={min}
        aria-valuemax={max}
        aria-valuenow={width}
        aria-valuetext={width + ' pixels'}
        title="Drag to resize sidebar · Double-click to reset"
        data-dragging={drag ? '' : undefined}
        onPointerDown={e => {
          if (e.button !== 0 || !e.isPrimary || drag) return;
          e.preventDefault();
          e.currentTarget.focus({ preventScroll: true });
          e.currentTarget.setPointerCapture(e.pointerId);
          setDrag({ pointerId: e.pointerId, offset: e.clientX - width, width });
        }}
        onPointerMove={e => {
          if (drag?.pointerId !== e.pointerId) return;
          setDrag(e.buttons & 1 ? { ...drag, width: e.clientX - drag.offset } : null);
        }}
        onPointerUp={e => {
          if (drag?.pointerId !== e.pointerId) return;
          const next = clamp(e.clientX - drag.offset);
          if (next !== clamp(preferred)) save(next);
          setDrag(null);
        }}
        onLostPointerCapture={e => { if (drag?.pointerId === e.pointerId) setDrag(null); }}
        onPointerCancel={e => { if (drag?.pointerId === e.pointerId) setDrag(null); }}
        onDoubleClick={() => save(DEFAULT_WIDTH)}
        onKeyDown={e => {
          if (e.key === 'Escape' && drag) {
            e.stopPropagation();
            e.currentTarget.releasePointerCapture(drag.pointerId);
            setDrag(null);
            return;
          }
          if (drag || e.altKey || e.ctrlKey || e.metaKey) return;
          const step = e.shiftKey ? 40 : 10;
          switch (e.key) {
            case 'ArrowLeft': save(clamp(width - step)); break;
            case 'ArrowRight': save(clamp(width + step)); break;
            case 'Home': save(min); break;
            case 'End': save(max); break;
            default: return;
          }
          e.preventDefault();
          e.stopPropagation();
        }}
      />
    </div>
  );
}
