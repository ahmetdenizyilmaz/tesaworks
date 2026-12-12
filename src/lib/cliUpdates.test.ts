import { expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { cliStartup, startCliUpdates, updateSummary, useCliUpdates } from './cliUpdates';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('./toast', () => ({ notify: vi.fn() }));

it('honors opt-out, checks each CLI once, and releases each launch independently even after errors', async () => {
  startCliUpdates(false);
  expect(invoke).not.toHaveBeenCalled();
  expect(cliStartup('claude')).toBeUndefined();
  let resolve!: (value: unknown) => void;
  vi.mocked(invoke).mockImplementation(async (_cmd, args) => {
    const { provider } = args as { provider: string };
    if (provider === 'codex') return new Promise(done => { resolve = done; });
    if (provider === 'claude') throw new Error('offline');
    return { status: 'missing' };
  });
  startCliUpdates(true);
  startCliUpdates(true);
  expect(invoke).toHaveBeenCalledTimes(3);
  await Promise.all([cliStartup('claude'), cliStartup('antigravity')]);
  expect(useCliUpdates.getState().claude?.status).toBe('failed');
  expect(useCliUpdates.getState().antigravity?.status).toBe('missing');
  expect(cliStartup('claude')).toBeUndefined();
  expect(cliStartup('codex')).toBeInstanceOf(Promise);
  resolve({ status: 'updated', before: '0.1.9', after: '0.1.10' });
  await cliStartup('codex');
  expect(updateSummary(useCliUpdates.getState().codex)).toBe('Updated · 0.1.9 → 0.1.10');
  expect(cliStartup('codex')).toBeUndefined();
});
