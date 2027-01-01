import { expect, it } from 'vitest';
import { claudeHooks } from './claudeHooks';

it('lists hooks in the format Claude Code uses and ignores anything else', () => {
  expect(claudeHooks({ hooks: {
    Stop: [{ hooks: [{ type: 'command', command: 'one' }, { type: 'prompt', prompt: 'two' }] }],
    PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'three' }] }],
  } })).toEqual([
    { event: 'Stop', matcher: '', command: 'one' }, { event: 'Stop', matcher: '', command: 'two' }, { event: 'PreToolUse', matcher: 'Bash', command: 'three' },
  ]);
  for (const other of [null, [], 'x', {}, { hooks: [] }, { hooks: { Stop: 'x' } }, { hooks: { Stop: [null, { hooks: 3 }, { command: 'old format' }] } }]) expect(claudeHooks(other)).toEqual([]);
});
