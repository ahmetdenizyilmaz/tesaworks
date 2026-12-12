import { Terminal } from '@xterm/xterm';
import { expect, it, vi } from 'vitest';
import { confirmedModel, watchTerminalModel, withTerminalModel } from './terminalModel';
import type { InstanceConfig } from '../types/instance';

it.each([
  ['claude', 'Select model', '❯ /model', 'Set model to Opus 5.5 and saved as your default for new sessions', 'opus'],
  ['antigravity', 'Switch Model', '> /model', 'Model set to Gemini 4 Carbon (Medium)', 'Gemini 4 Carbon (Medium)'],
] as const)('tracks an explicit %s selection once, even with ANSI output and wrapped lines', async (provider, menu, prompt, result, expected) => {
  const terminal = new Terminal({ cols: 36, rows: 12 });
  const save = vi.fn();
  const stop = watchTerminalModel(terminal, provider, save)!;
  const render = (text: string) => new Promise<void>(done => terminal.write('\x1b[2J\x1b[H' + text, done));
  const output = prompt + '\r\n  ⎿ \u00a0\x1b[1m' + result + '\x1b[0m';
  try {
    await render(output);
    await render(menu);
    expect(save).not.toHaveBeenCalled();
    terminal.input('\r', true);
    await render(output);
    await vi.waitFor(() => expect(save).toHaveBeenCalledWith(expected));
    await render(output);
    await new Promise(resolve => setTimeout(resolve, 70));
    expect(save).toHaveBeenCalledTimes(1);
  } finally {
    stop();
    terminal.dispose();
  }
});

it('ignores a replay, normal responses, cancelled selections and other providers', async () => {
  const terminal = new Terminal();
  const save = vi.fn();
  const stop = watchTerminalModel(terminal, 'claude', save)!;
  const render = (text: string) => new Promise<void>(done => terminal.write(text, done));
  try {
    await render('❯ /model\r\n  ⎿ Set model to Sonnet 5.5\r\n❯ hello');
    terminal.input('\r', true);
    await render('\r\n❯ /model\r\n  ⎿ Set model to Haiku 4.5');
    await new Promise(resolve => setTimeout(resolve, 90));
    expect(save).not.toHaveBeenCalled();
    expect(confirmedModel('claude', ['❯ /model', '⎿ Cancelled'])).toBeUndefined();
    expect(confirmedModel('claude', ['❯ /model', '⎿ Model set to Gemini 4'])).toBeUndefined();
    expect(confirmedModel('claude', ['❯ /model', 'Set model to Opus'])).toBeUndefined();
    expect(watchTerminalModel(terminal, 'codex', save)).toBeUndefined();
  } finally {
    stop();
    terminal.dispose();
  }
});

it('preserves explicit Claude IDs, aliases and the default', () => {
  expect(confirmedModel('claude', ['❯ /model claude-opus-test', '⎿ Set model to Opus'])).toBe('claude-opus-test');
  expect(confirmedModel('claude', ['❯ /model', '⎿ Set model to Sonnet 4.5 (1M context)'])).toBe('sonnet[1m]');
  expect(confirmedModel('claude', ['❯ /model default', '⎿ Set model to Default'])).toBe('');
});

it('keeps both agy settings in sync without overriding embedded effort or the original config', () => {
  const config = { agentProvider: 'antigravity', model: 'old', cwd: 'project',
    antigravity: { model: 'old', permission: 'review', effort: 'high' } } as InstanceConfig;
  const model = 'Gemini 4 Carbon (Medium)';
  expect(withTerminalModel(config, model)).toEqual({ ...config, model,
    antigravity: { model, permission: 'review', effort: '' } });
  expect(config.antigravity?.model).toBe('old');
});
