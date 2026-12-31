import { expect, it } from 'vitest';
import { findBoardPanel } from './useBoardPanels';

const panels = [
  { id: 'a', name: 'First', key: 'codex:thread-1' },
  { id: 'b', name: 'Second', key: 'claude:session-2' },
  { id: 'c', name: 'New', key: null },
];
it('finds the panel by conversation after a restart gave it a new id', () => {
  expect(findBoardPanel({ sessionKey: 'codex:thread-1', panelId: 'gone' }, panels)?.id).toBe('a');
  // The panel that posted may hold another conversation by now.
  expect(findBoardPanel({ sessionKey: 'codex:thread-1', panelId: 'b' }, panels)?.id).toBe('a');
});
it('falls back to the panel that posted, and never guesses', () => {
  expect(findBoardPanel({ sessionKey: 'panel:c', panelId: 'c' }, panels)?.id).toBe('c');
  expect(findBoardPanel({ sessionKey: 'claude:before-clear', panelId: 'b' }, panels)?.id).toBe('b');
  expect(findBoardPanel({ sessionKey: 'claude:closed', panelId: 'gone' }, panels)).toBeUndefined();
});
