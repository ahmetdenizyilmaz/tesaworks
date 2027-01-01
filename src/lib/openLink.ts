import { open } from '@tauri-apps/plugin-shell';
import { notify } from './toast';

/** The address a link in a message leads to, or null if it is not for a browser.
 *  `HTTPS://x` and `//x` count as web addresses, as they do for a browser. */
export function webAddress(href: string): string | null {
  if (!/^(https?:|mailto:|\/\/)/i.test(href.trim())) return null;
  try { return new URL(href.trim(), 'https://tesaworks.invalid').href; } catch { return null; }
}

/** Every click on a link in a message ends here. Nothing may load in the window
 *  itself: its page can start programs. */
export function followLink(event: { preventDefault(): void; currentTarget: HTMLAnchorElement }): void {
  event.preventDefault();
  const href = event.currentTarget.getAttribute('href') ?? '';
  // Footnotes lead to another place in the same message.
  if (href.startsWith('#')) {
    const id = decodeURIComponent(href.slice(1));
    event.currentTarget.closest('.markdown-content, .markdown-preview')?.querySelector(`#${CSS.escape(id)}`)?.scrollIntoView({ block: 'nearest' });
    return;
  }
  const address = webAddress(href);
  if (!address) { notify(`This link has no web address: ${href}`); return; }
  open(address).catch(() => notify(`Could not open ${address}`));
}
