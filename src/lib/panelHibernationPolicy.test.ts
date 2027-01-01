import { beforeEach, describe, expect, it, vi } from 'vitest';
import { canAutoHibernate, elapsedAppTime, normalizeHibernation } from './panelHibernationPolicy';
import { forgetPanelActivity, idleTime, idleTimeToSave, isPanelViewed, noteTerminalInput, panelActivityRevision, setIdleTime, setPanelViewed, touchPanel } from './panelActivityClock';

const idle = { enabledMinutes: 60, idleMs: 3600_000, focused: false, busy: false,
  knownIdle: true, hasDraft: false, starting: false, sleeping: false };
describe('safe idle policy', () => {
  it('sleeps only after the configured running-time threshold', () => {
    expect(canAutoHibernate(idle)).toBe(true);
    expect(canAutoHibernate({ ...idle, idleMs: 3599_999 })).toBe(false);
    expect(canAutoHibernate({ ...idle, enabledMinutes: 0 })).toBe(false);
    expect(canAutoHibernate({ ...idle, enabledMinutes: NaN })).toBe(false);
  });
  it.each(['focused', 'busy', 'hasDraft', 'starting', 'sleeping'] as const)('protects %s panels', flag => {
    expect(canAutoHibernate({ ...idle, [flag]: true })).toBe(false);
  });
  it('never interprets missing provider activity as idle', () => {
    expect(canAutoHibernate({ ...idle, knownIdle: false })).toBe(false);
    // The screen of a terminal can still tell; Rust is asked about it.
    expect(canAutoHibernate({ ...idle, knownIdle: false, terminal: true })).toBe(true);
  });
  it('counts normal app ticks and ignores computer suspend / timer suspension', () => {
    expect(elapsedAppTime(1000, 16000)).toBe(15000);
    expect(elapsedAppTime(1000, 86401_000)).toBe(0);
    expect(elapsedAppTime(1000, 50)).toBe(0);
    // Restart the clock at zero: the saved duration has no date to age offline.
    const restored = normalizeHibernation({ idleMs: 28 * 60_000 });
    expect(restored.idleMs + elapsedAppTime(0, 15000)).toBe(28 * 60_000 + 15000);
  });
  it('normalizes legacy / corrupt workspace fields', () => {
    expect(normalizeHibernation()).toEqual({ idleMs: 0, sleeping: false, previewId: undefined });
    expect(normalizeHibernation({ idleMs: -100, previewId: '../secret' }).idleMs).toBe(0);
    expect(normalizeHibernation({ idleMs: Infinity }).idleMs).toBe(0);
    expect(normalizeHibernation({ sleeping: true }).sleeping).toBe(true);
  });
});

describe('input and focus tracking', () => {
  beforeEach(() => forgetPanelActivity('p'));
  it('counts typing, pasting, clicks on keys and history browsing as use', () => {
    for (const data of ['d', '\r', '\x1b[200~first\nsecond\x1b[201~', '\x03', '\x1b[A', '\x1b', '\x1b[1;5C', 'ğ']) {
      const before = panelActivityRevision('p');
      noteTerminalInput('p', data); expect(panelActivityRevision('p'), JSON.stringify(data)).toBe(before + 1);
    }
  });
  it('does not mistake terminal replies, focus reports or mouse movement for use', () => {
    for (const data of ['\x1b[12;5R', '\x1b[?1;2c', '\x1b[>0;276;0c', '\x1b[0n', '\x1b[?2026;2$y', '\x1b]10;rgb:ffff/ffff/ffff\x07', '\x1b]11;rgb:0/0/0\x1b\\',
      '\x1b[I', '\x1b[O', '\x1bP>|xterm.js(6.0.0)\x1b\\', '\x1b[<35;10;5M', '\x1b[<0;10;5m', '\x1b[M !!', '\x1b[?1;2c\x1b[12;5R']) noteTerminalInput('p', data);
    expect(panelActivityRevision('p')).toBe(0);
  });
  it('saves a resting time that changes rarely, and never one from before the last use', () => {
    vi.useFakeTimers({ toFake: ['performance'] });
    try {
      idleTimeToSave('p', true); // start of a new five minutes
      setIdleTime('p', 15_000); const first = idleTimeToSave('p', true);
      setIdleTime('p', 30_000); vi.advanceTimersByTime(15_000);
      expect([first, idleTimeToSave('p'), idleTimeToSave('p', true)]).toEqual([15_000, 15_000, 30_000]);
      touchPanel('p'); expect(idleTime('p')).toBe(0);
      expect(idleTimeToSave('p')).toBe(0);
      setIdleTime('p', 15_000); expect(idleTimeToSave('p')).toBe(0);
      vi.advanceTimersByTime(301_000); expect(idleTimeToSave('p')).toBe(15_000);
    } finally { vi.useRealTimers(); }
  });
  it('keeps office focus protection when its terminal view unmounts', () => {
    setPanelViewed('p', true); setPanelViewed('p', true, 'office');
    setPanelViewed('p', false); expect(isPanelViewed('p')).toBe(true);
    setPanelViewed('p', false, 'office'); expect(isPanelViewed('p')).toBe(false);
  });
});
