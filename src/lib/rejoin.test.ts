import { beforeEach, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
beforeEach(() => { vi.resetModules(); vi.mocked(invoke).mockReset(); });

it('starts normally when nothing outlived the page, or the question fails', async () => {
  const fresh = await import('./rejoin');
  vi.mocked(invoke).mockResolvedValueOnce([]).mockResolvedValueOnce(null);
  expect(await fresh.findLivePanels()).toBe(false);
  expect(await fresh.rejoinTerminal('a', 80, 24)).toBe(false);
  expect(await fresh.rejoinChat('a')).toBeNull();
  vi.mocked(invoke).mockRejectedValueOnce(new Error('no'));
  expect(await fresh.findLivePanels()).toBe(false);
  expect(invoke).toHaveBeenCalledTimes(4);
});

it('joins a running panel once; a later restart starts a new process', async () => {
  const rejoin = await import('./rejoin');
  vi.mocked(invoke).mockResolvedValueOnce(['a']).mockResolvedValueOnce('{}').mockResolvedValueOnce(true);
  expect(await rejoin.findLivePanels()).toBe(true);
  expect(rejoin.keptWorkspace()).toBe('{}');
  expect(rejoin.isLivePanel('a')).toBe(true);
  expect(rejoin.isLivePanel('b')).toBe(false);
  expect(await rejoin.rejoinTerminal('a', 80, 24)).toBe(true);
  expect(invoke).toHaveBeenLastCalledWith('pty_rejoin', { id: 'a', cols: 80, rows: 24 });
  expect(await rejoin.rejoinTerminal('a', 80, 24)).toBe(false);
});
