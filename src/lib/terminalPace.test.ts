import { beforeEach, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { forgetTerminalPace, setTerminalShown, setTerminalWatched, terminalStarted } from './terminalPace';
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => undefined) }));
const told = () => vi.mocked(invoke).mock.calls.map(c => (c[1] as { hidden: boolean }).hidden);
beforeEach(() => { forgetTerminalPace('p'); vi.clearAllMocks(); });

it('slows a terminal down only while nobody sees it, and tells each change once', () => {
  const a = {}, b = {};
  setTerminalShown('p', a, true); setTerminalShown('p', a, true);
  expect(told()).toEqual([]);
  // Moving between groups: the new view can appear before the old one is gone.
  setTerminalShown('p', b, true); setTerminalShown('p', a, false);
  expect(told()).toEqual([]);
  setTerminalShown('p', b, false); setTerminalShown('p', b, false);
  expect(told()).toEqual([true]);
  setTerminalWatched('p', true); setTerminalWatched('p', true);
  expect(told()).toEqual([true, false]);
  setTerminalWatched('p', false); setTerminalShown('p', a, true);
  expect(told()).toEqual([true, false, true, false]);
});
it('tells a new terminal that it is hidden', () => {
  setTerminalShown('p', {}, false);
  const view = {}; setTerminalShown('p', view, true); setTerminalShown('p', view, false);
  vi.clearAllMocks();
  terminalStarted('p');
  expect(told()).toEqual([true]);
});
