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

const MOVING_MS = 600, REST_MS = 125;
/** What can start a movement: clicks, shortcuts, animations and scrolling. */
const MOVES = ['pointerdown', 'pointerup', 'keydown', 'transitionrun', 'animationstart', 'scroll', 'wheel'] as const;

/** Keeps a native view exactly over its element. Returns whether the panel is
 *  too small to be used without focusing it first. */
export function useNativeView({ id, site, surface, ready, poll, every, onError }: Options): boolean {
  const [clickToFocus, setClickToFocus] = useState(false);
  const latest = useRef({ poll, onError });
  latest.current = { poll, onError };
  useEffect(() => {
    if (!ready) return;
    const view = surface.current?.ownerDocument.defaultView ?? window;
    let disposed = false, frame = 0, rest: number | undefined, busy = false, lastBounds = '', nextPoll = 0;
    // Every frame while something may move, otherwise a few times a second.
    let movingUntil = performance.now() + MOVING_MS;
    const next = () => { rest = undefined; frame = view.requestAnimationFrame(() => void tick()); };
    const moving = () => {
      movingUntil = performance.now() + MOVING_MS;
      if (rest !== undefined) { view.clearTimeout(rest); next(); }
    };
    const pointer = (event: PointerEvent) => { if (event.buttons) moving(); };
    const tick = async () => {
      if (disposed) return;
      if (performance.now() < movingUntil) next();
      else rest = view.setTimeout(next, REST_MS);
      if (busy || !surface.current) return;
      const preference = useBrowserViewStore.getState().preferences[site];
      setClickToFocus(browserNeedsFocus(surface.current, preference));
      const bounds = measureBrowserSurface(surface.current, preference);
      const key = JSON.stringify(bounds);
      busy = true;
      try {
        if (key !== lastBounds) {
          moving();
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
    const doc = view.document;
    view.addEventListener('resize', moving);
    doc.addEventListener('pointermove', pointer, true);
    for (const name of MOVES) doc.addEventListener(name, moving, true);
    void tick();
    return () => {
      disposed = true;
      view.cancelAnimationFrame(frame);
      view.clearTimeout(rest);
      view.removeEventListener('resize', moving);
      doc.removeEventListener('pointermove', pointer, true);
      for (const name of MOVES) doc.removeEventListener(name, moving, true);
      void browserCommand(id, 'browser_panel_bounds', { bounds: null }).catch(() => {});
    };
  }, [id, site, surface, ready, every]);
  return clickToFocus;
}
