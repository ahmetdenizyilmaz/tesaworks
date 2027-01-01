import { beforeEach, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { useChatStore } from '../store/chatStore';
import { useInstanceStore } from '../store/instanceStore';
import { hasPanelDraft, panelDraft } from '../hooks/usePanelDraft';
import { dropQueue, QUEUE, submitToClaude, type QueuedMessage } from './claudeChat';
import type { InstanceConfig } from '../types/instance';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => undefined) }));
const config: InstanceConfig = { cwd: 'C:/test', model: 'test', systemPrompt: '', permissionMode: 'default',
  dangerouslySkipPermissions: false, allowedTools: [], maxBudget: 0, agentMode: false, panelView: 'chat' };
let id = '';
const calls = () => vi.mocked(invoke).mock.calls.map(([command, args]) => command === 'stream_send_message' ? (args as { message: string }).message : command);
const queue = () => (panelDraft<QueuedMessage[]>(id, QUEUE) ?? []).map(m => m.text);
const settle = () => new Promise(done => setTimeout(done));
const endTurn = async () => { useChatStore.getState().setStreaming(id, false); await settle(); };
beforeEach(() => {
  vi.clearAllMocks();
  useInstanceStore.setState({ instances: new Map() });
  id = useInstanceStore.getState().addInstance(config, 'Chat');
  useChatStore.getState().initSession(id);
});

it('sends waiting messages one turn at a time, without the panel being on screen', async () => {
  submitToClaude(id, 'one');
  submitToClaude(id, 'two', ['C:/a.png']);
  submitToClaude(id, '  ');
  submitToClaude(id, 'three');
  await settle();
  expect(calls()).toEqual(['one']);
  expect(queue()).toEqual(['two', 'three']);
  expect(hasPanelDraft(id)).toBe(true);
  useChatStore.getState().pushCliWarning(id, 'something else changed');
  await settle();
  expect(calls()).toEqual(['one']);
  await endTurn();
  expect(calls()).toEqual(['one', 'two']);
  expect(vi.mocked(invoke)).toHaveBeenLastCalledWith('stream_send_message', { id, message: 'two', images: ['C:/a.png'] });
  await endTurn();
  await endTurn();
  expect(calls()).toEqual(['one', 'two', 'three']);
  expect(hasPanelDraft(id)).toBe(false);
});

it('does not lose a message sent while another one is still on its way', async () => {
  let arrived!: () => void;
  vi.mocked(invoke).mockImplementationOnce(() => new Promise<void>(done => { arrived = done; }));
  submitToClaude(id, 'one');
  await settle();
  // The answer came before the command returned.
  useChatStore.getState().setStreaming(id, false);
  submitToClaude(id, 'two');
  await settle();
  expect(calls()).toEqual(['one']);
  arrived();
  await settle();
  expect(calls()).toEqual(['one', 'two']);
});

it('keeps the rest when a message could not be sent', async () => {
  const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
  submitToClaude(id, 'one');
  submitToClaude(id, 'two');
  submitToClaude(id, 'three');
  vi.mocked(invoke).mockRejectedValueOnce(new Error('claude was not found'));
  await endTurn();
  expect(useChatStore.getState().sessions.get(id)).toMatchObject({ isStreaming: false, error: 'Error: claude was not found' });
  useChatStore.getState().pushCliWarning(id, 'unrelated');
  await settle();
  expect(queue()).toEqual(['three']);
  submitToClaude(id, 'four');
  await settle();
  expect(calls().at(-1)).toBe('three');
  logged.mockRestore();
});

it('clears the conversation in its turn and goes on with what comes after', async () => {
  useInstanceStore.getState().setClaudeSessionId(id, 'old');
  submitToClaude(id, 'one');
  submitToClaude(id, '/clear');
  submitToClaude(id, 'new topic');
  await settle();
  await endTurn();
  expect(calls()).toEqual(['one', 'stream_clear', 'new topic']);
  expect(useChatStore.getState().sessions.get(id)?.messages).toHaveLength(1);
  expect(useInstanceStore.getState().instances.get(id)?.claudeSessionId).toBeFalsy();
});

it('starts nothing for a panel that is being closed', async () => {
  submitToClaude(id, 'one');
  submitToClaude(id, 'two');
  await settle();
  dropQueue(id);
  await endTurn();
  expect(calls()).toEqual(['one']);
});
