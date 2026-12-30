import type { Terminal } from '@xterm/xterm';
import { WebglAddon } from '@xterm/addon-webgl';
import { useSettingsStore } from '../store/settingsStore';

/** Chromium drops the oldest of more than 16 WebGL contexts in a page, and the
 * office and plugins need some too. Further terminals use the DOM renderer until
 * they are focused, which takes the place of the one focused longest ago. */
export const MAX_GPU_TERMINALS = 10;
const HIDDEN_RELEASE_MS = 3000;
const LOSS_RETRY_MS = 10_000;
const MAX_LOSSES = 3;
/** One graphics reset reaches every terminal within moments: count it once. */
const SAME_LOSS_MS = 5000;
const FORGET_LOSS_MS = 10 * 60_000;

/** When the graphics card last failed us: a reset, or a refused context. */
let losses: number[] = [];
const noteLoss = () => {
  const now = Date.now();
  if (now - (losses[losses.length - 1] ?? -Infinity) > SAME_LOSS_MS) losses.push(now);
};
/** Failing again and again: stay with the DOM renderer for a while. */
const unreliable = () => {
  losses = losses.filter(time => Date.now() - time < FORGET_LOSS_MS);
  return losses.length >= MAX_LOSSES;
};
const waiting = new Set<() => void>();
/** Terminals on the GPU, least recently focused first, with how to evict each. */
const owners = new Map<Terminal, () => void>();

type CoreService = { isCursorHidden: boolean };
type RendererInternals = { _renderer?: { _coreService: CoreService; _gl: WebGL2RenderingContext } };

/**
 * Draw a terminal on the GPU while it is visible, and with xterm's DOM renderer
 * otherwise: when the setting is off, WebGL is missing, too many terminals are
 * open or the graphics driver resets. Only drawing changes; the parser, buffer
 * and PTY are untouched. `changed` runs after a switch because the character
 * cells of the two renderers can differ by a fraction of a pixel.
 */
export function installTerminalRenderer(terminal: Terminal, changed: () => void) {
  const element = terminal.element;
  const view = element?.ownerDocument.defaultView;
  if (!element || !view) return { dispose() {} };
  let addon: WebglAddon | undefined;
  let gl: WebGL2RenderingContext | undefined;
  let visible = element.getBoundingClientRect().width > 0;
  let disposed = false;
  let hiddenTimer = 0;
  let retryTimer = 0;

  const start = (first = false) => {
    waiting.delete(wait);
    if (disposed || addon || !visible || unreliable()
      || !useSettingsStore.getState().settings.gpuTerminals) return;
    if (owners.size >= MAX_GPU_TERMINALS) {
      if (!first) { waiting.add(wait); return; }
      owners.values().next().value?.();
    }
    const next = new WebglAddon();
    try {
      terminal.loadAddon(next);
    } catch (error) {
      // Often temporary: the driver is resetting or memory is short.
      noteLoss();
      next.dispose();
      retryLater();
      console.warn('GPU terminal drawing is unavailable for now:', error);
      return;
    }
    addon = next;
    owners.set(terminal, evict);
    // xterm is pinned: these internals are covered by test-terminal-gpu.mjs.
    const renderer = (next as unknown as RendererInternals)._renderer;
    gl = renderer?._gl;
    if (renderer) {
      // terminalCursor.ts hides the cursor with CSS, which cannot reach a
      // canvas. Hide it from this renderer only, so replies to the CLI about
      // the cursor's state stay correct.
      const core = renderer._coreService;
      renderer._coreService = Object.create(core, { isCursorHidden: {
        get: () => core.isCursorHidden || element.classList.contains('terminal-cursor-guarded'),
      } }) as CoreService;
    }
    next.onContextLoss(() => {
      noteLoss();
      stop();
      changed();
      retryLater();
    });
    changed();
  };

  const wait = () => start();
  const retryLater = () => {
    view.clearTimeout(retryTimer);
    retryTimer = view.setTimeout(wait, LOSS_RETRY_MS);
  };
  const release = () => {
    if (!addon) return;
    addon.dispose();
    // The addon leaves its context to the garbage collector. Until then it
    // counts towards the limit and can evict a visible terminal's context.
    gl?.getExtension('WEBGL_lose_context')?.loseContext();
    addon = undefined;
    gl = undefined;
    owners.delete(terminal);
  };
  const stop = () => {
    waiting.delete(wait);
    if (!addon) return;
    release();
    waiting.values().next().value?.();
  };
  // A hidden terminal asks again when it is shown; waiting would waste a free place.
  const evict = () => { release(); if (visible) waiting.add(wait); changed(); };
  const focused = () => {
    if (owners.delete(terminal)) owners.set(terminal, evict);
    else start(true);
  };
  element.addEventListener('focusin', focused);

  const observer = new view.IntersectionObserver(entries => {
    visible = entries[entries.length - 1].isIntersecting;
    view.clearTimeout(hiddenTimer);
    if (visible) start();
    else {
      waiting.delete(wait);
      hiddenTimer = view.setTimeout(stop, HIDDEN_RELEASE_MS);
    }
  });
  observer.observe(element);
  const unsubscribe = useSettingsStore.subscribe((state, previous) => {
    if (state.settings.gpuTerminals === previous.settings.gpuTerminals) return;
    if (state.settings.gpuTerminals) { losses = []; start(); }
    else { stop(); changed(); }
  });
  // Before the first fit, so the CLI starts with this renderer's columns.
  start();

  return {
    dispose() {
      disposed = true;
      view.clearTimeout(hiddenTimer);
      view.clearTimeout(retryTimer);
      observer.disconnect();
      element.removeEventListener('focusin', focused);
      unsubscribe();
      stop();
    },
  };
}
