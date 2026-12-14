// The same listener runs in the panel and inline in the self-contained HTML
// export. Keep the existing player mounted so the slide and timer survive.
export function installPresentation(root) {
  const doc = root.ownerDocument;
  const toggle = root.querySelector('.cw-fullscreen');
  const error = root.querySelector('.cw-fullscreen-error');
  const active = () => doc.fullscreenElement === root;
  const events = new AbortController();
  const options = { signal: events.signal };
  let timeout;

  function reveal() {
    if (!active()) return;
    clearTimeout(timeout);
    root.removeAttribute('data-idle');
    timeout = setTimeout(() => root.setAttribute('data-idle', ''), 2500);
  }

  function sync() {
    const full = active();
    const label = full ? toggle.dataset.exit : toggle.dataset.enter;
    toggle.setAttribute('aria-label', label);
    toggle.title = label + (full ? ' (Esc)' : ' (F)');
    if (full) {
      root.setAttribute('role', 'dialog');
      root.setAttribute('aria-modal', 'true');
      root.focus({ preventScroll: true });
      reveal();
    } else if (root.hasAttribute('aria-modal')) {
      clearTimeout(timeout);
      root.removeAttribute('data-idle');
      root.removeAttribute('role');
      root.removeAttribute('aria-modal');
      toggle.focus({ preventScroll: true });
    }
  }

  async function change() {
    error.hidden = true;
    try {
      if (active()) await doc.exitFullscreen();
      else await root.requestFullscreen();
    } catch {
      error.hidden = false;
    }
  }

  function keydown(event) {
    if (event.isComposing || event.altKey || event.ctrlKey || event.metaKey) return;
    const full = active();
    if (!full && !root.contains(event.target)) return;
    if (full) reveal();
    const key = event.key;
    if (full && key === 'Tab') {
      const buttons = root.querySelectorAll('button:enabled');
      const first = buttons[0], last = buttons[buttons.length - 1];
      if (event.shiftKey ? doc.activeElement === first || doc.activeElement === root : doc.activeElement === last) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
      }
      return;
    }
    if (key.toLowerCase() === 'f' || (full && key === 'Escape')) {
      if (!event.repeat) void change();
    } else if (key === 'ArrowRight' || key === 'ArrowLeft') {
      root.querySelector(key === 'ArrowRight' ? '.cw-next' : '.cw-prev').click();
    } else if (full && key === ' ') {
      if (!event.repeat) root.querySelector('.cw-play').click();
    } else return;
    event.preventDefault();
    event.stopPropagation();
  }

  toggle.addEventListener('click', change, options);
  // Slides are replaced on navigation, so delegate on the persistent player.
  root.addEventListener('dblclick', event => {
    if (event.target.closest('.cw-stage') && !event.target.closest('button')) void change();
  }, options);
  for (const event of ['pointermove', 'pointerdown', 'focusin']) root.addEventListener(event, reveal, options);
  doc.addEventListener('fullscreenchange', sync, options);
  doc.addEventListener('keydown', keydown, { ...options, capture: true });
  sync();
  return () => {
    events.abort();
    clearTimeout(timeout);
    if (active()) void doc.exitFullscreen().catch(() => {});
  };
}
