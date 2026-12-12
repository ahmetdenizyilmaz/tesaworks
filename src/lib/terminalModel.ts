import type { Terminal } from '@xterm/xterm';
import type { InstanceConfig } from '../types/instance';

type Provider = 'claude' | 'antigravity';

// Read rendered rows so ANSI cursor movements and incremental repaints are
// resolved by xterm. Never infer a choice from the model list or welcome text.
function screen(terminal: Terminal) {
  const buffer = terminal.buffer.active;
  const rows: string[] = [];
  for (let i = buffer.baseY; i < buffer.baseY + terminal.rows; i++) {
    const row = buffer.getLine(i);
    if (!row) continue;
    const text = row.translateToString(true);
    if (row.isWrapped && rows.length) rows[rows.length - 1] += text;
    else rows.push(text);
  }
  return rows.map(line => line.trim().replace(/\s+/g, ' '));
}

export function confirmedModel(provider: Provider, lines: string[]): string | undefined {
  for (let i = lines.length - 1; i > 0; i--) {
    const command = /^[❯>]\s*\/model(?:\s+([a-z0-9][\w.:/\[\]-]*))?$/i.exec(lines[i - 1]);
    if (!command) continue;
    if (provider === 'antigravity') {
      // agy saves and accepts the complete display name, including effort.
      const match = /^⎿ Model set to ([\p{L}\d][\p{L}\d ._()/:+-]{0,127})$/u.exec(lines[i]);
      return match?.[1];
    }
    const match = /^⎿ Set model to (.+)$/i.exec(lines[i]);
    if (!match) return;
    if (command[1]) return command[1] === 'default' ? '' : command[1];
    const label = match[1].replaceAll('`', '').split(/ and saved | with \w+ effort/i)[0];
    if (/^default\b/i.test(label)) return '';
    const family = /^(?:Claude )?(Opus|Sonnet|Haiku|Fable)\b/i.exec(label);
    if (family) return family[1].toLowerCase() + (/\b1m\b/i.test(label) ? '[1m]' : '');
    return /^[a-z0-9][\w.:/\[\]-]*$/i.test(label) ? label : undefined;
  }
}

export function withTerminalModel(config: InstanceConfig, model: string): InstanceConfig {
  if (config.agentProvider === 'antigravity' && config.antigravity) {
    return { ...config, model, antigravity: { ...config.antigravity, model, effort: '' } };
  }
  return { ...config, model };
}

export function watchTerminalModel(terminal: Terminal, provider: InstanceConfig['agentProvider'] = 'claude',
  save: (model: string) => void) {
  if (provider !== 'claude' && provider !== 'antigravity') return;
  let until = 0;
  let previous: string | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  function check() {
    if (!until || Date.now() > until) return;
    const model = confirmedModel(provider as Provider, screen(terminal));
    if (model === undefined || model === previous) return;
    until = 0;
    save(model);
  }
  const input = terminal.onData(data => {
    if (data !== '\r' && data !== '\n') return;
    const lines = screen(terminal);
    const picker = provider === 'claude' ? 'Select model' : 'Switch Model';
    // Only arm after a local selection or direct /model command. Replayed
    // scrollback and prompts in ordinary assistant output cannot arm a watcher.
    const prompt = [...lines].reverse().find(line => /^[─ ]*[❯>]/.test(line));
    until = lines.includes(picker) || /^[─ ]*[❯>]\s*\/model\b/.test(prompt ?? '') ? Date.now() + 5000 : 0;
    previous = until ? confirmedModel(provider, lines) : undefined;
  });
  const output = terminal.onWriteParsed(() => {
    if (!until || Date.now() > until) return;
    clearTimeout(timer);
    timer = setTimeout(check, 45);
  });
  return () => {
    clearTimeout(timer);
    input.dispose();
    output.dispose();
  };
}
