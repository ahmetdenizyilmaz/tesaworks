import { useEffect, useRef, useState, type RefObject } from 'react';
import { browserCommand, browserNeedsFocus, measureBrowserSurface } from '../lib/browserPanels';
import { useBrowserViewStore } from '../store/browserViewStore';

interface Options {
  id: string;
  site: string;
  surface: RefObject<HTMLDivElement | null>;
  /** The native view exists. */
  ready: boolean;
  /** Asked regularly, in turn with moving the view. */
  poll: (visible: boolean) => Promise<void>;
  every: number;
  onError: (error: string) => void;
}

/** Keeps a native view exactly over its element. Returns whether the panel is
 *  too small to be used without focusing it first. */
export function useNativeView({ id, site, surface, ready, poll, every, onError }: Options): boolean {
  const [clickToFocus, setClickToFocus] = useState(false);
  const latest = useRef({ poll, onError });
  latest.current = { poll, onError };
  useEffect(() => {
    if (!ready) return;
    const view = surface.current?.ownerDocument.defaultView ?? window;
    let disposed = false, frame = 0, busy = false, lastBounds = '', nextPoll = 0;
    const tick = async () => {
      if (disposed) return;
      frame = view.requestAnimationFrame(() => void tick());
      if (busy || !surface.current) return;
      const preference = useBrowserViewStore.getState().preferences[site];
      setClickToFocus(browserNeedsFocus(surface.current, preference));
      const bounds = measureBrowserSurface(surface.current, preference);
      const key = JSON.stringify(bounds);
      busy = true;
      try {
        if (key !== lastBounds) {
          await browserCommand(id, 'browser_panel_bounds', { bounds, windowLabel: surface.current.ownerDocument.documentElement.dataset.workspaceWindow ?? 'main' });
          lastBounds = key;
        }
        if (Date.now() >= nextPoll) {
          nextPoll = Date.now() + every;
          await latest.current.poll(!!bounds);
          if (!disposed) latest.current.onError('');
        }
      } catch (e) {
        if (!disposed) latest.current.onError(String(e));
      } finally { busy = false; }
    };
    void tick();
    return () => {
      disposed = true;
      view.cancelAnimationFrame(frame);
      void browserCommand(id, 'browser_panel_bounds', { bounds: null }).catch(() => {});
    };
  }, [id, site, surface, ready, every]);
  return clickToFocus;
}
