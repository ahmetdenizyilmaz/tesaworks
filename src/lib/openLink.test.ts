import { beforeEach, expect, it, vi } from 'vitest';
import { open } from '@tauri-apps/plugin-shell';
import { followLink, webAddress } from './openLink';
import { notify } from './toast';

vi.mock('@tauri-apps/plugin-shell', () => ({ open: vi.fn(async () => {}) }));
vi.mock('./toast', () => ({ notify: vi.fn() }));
beforeEach(() => vi.clearAllMocks());

const click = (href: string | null) => {
  const event = { preventDefault: vi.fn(), currentTarget: { getAttribute: () => href, closest: () => null } as unknown as HTMLAnchorElement };
  followLink(event);
  return event.preventDefault;
};

it('sends every spelling of a web address to the browser', () => {
  expect(webAddress('HTTPS://Example.com/A')).toBe('https://example.com/A');
  expect(webAddress('//example.com/?a=1')).toBe('https://example.com/?a=1');
  expect(webAddress(' http://localhost:3000')).toBe('http://localhost:3000/');
  expect(webAddress('mailto:a@b.c')).toBe('mailto:a@b.c');
  for (const other of ['', 'docs/a', '/x', 'javascript:alert(1)', 'file:///c:/x', 'tauri://localhost', 'http://']) expect(webAddress(other)).toBeNull();
});

it('never lets a link load in the window itself', () => {
  for (const href of ['https://example.com', 'HTTPS://example.com', '//example.com/?a=1', 'other', '/x?y', '', null, 'irc://x', '#note']) {
    expect(click(href), String(href)).toHaveBeenCalledOnce();
  }
  expect(vi.mocked(open).mock.calls).toEqual([['https://example.com/'], ['https://example.com/'], ['https://example.com/?a=1']]);
  expect(notify).toHaveBeenCalledTimes(5);
});
