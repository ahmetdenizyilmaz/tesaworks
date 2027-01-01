// Real chat panels side by side: what was typed, attached or queued must survive.
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { mockIPC, mockWindows } from '@tauri-apps/api/mocks';
import { MosaicLayout } from '../src/components/layout/MosaicLayout';
import { DetachedWindows } from '../src/components/windows/DetachedWindows';
import { ClaudeMdDialog } from '../src/components/dialogs/ClaudeMdDialog';
import { SettingsDialog } from '../src/components/dialogs/SettingsDialog';
import { useInstanceStore } from '../src/store/instanceStore';
import { useLayoutStore } from '../src/store/layoutStore';
import { useChatStore } from '../src/store/chatStore';
import { useLlmChatStore } from '../src/store/llmChatStore';
import { useWorkspaceWindowStore } from '../src/store/workspaceWindowStore';
import * as windows from '../src/lib/workspaceWindows';
import '../src/styles/global.css';
import '../src/styles/mosaic.css';
import '../src/styles/chat.css';
import '../src/styles/codex.css';

const files = window.files = {
  'C:\\Users\\me\\.claude\\settings.json': JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'play-sound done' }] }] } }),
  'C:\\work\\one\\CLAUDE.md': 'project rules',
};
window.calls = [];
window.hold = {};
mockWindows('main');
mockIPC(async (command, args) => {
  window.calls.push({ command, args });
  if (window.hold[command]) await new Promise((resolve, reject) => { window.hold[command] = fail => fail ? reject(new Error(fail)) : resolve(); });
  if (command === 'save_chat_image') return `${args.projectDir}\\.tessera-images\\${window.calls.length}.png`;
  if (command === 'list_slash_commands' || command === 'list_project_files') return [];
  if (command === 'codex_discover') return { models: [], account: {} };
  if (command === 'codex_configure') return { generation: 'g', threadId: 't', thread: { id: 't', cwd: 'C:\\work\\two', turns: [] }, events: [], requests: [], resumable: false, materialized: true, busy: false, alive: true };
  if (command === 'plugin:path|resolve_directory') return 'C:\\Users\\me';
  if (command === 'plugin:path|join') return args.paths.join('\\');
  if (command === 'plugin:fs|exists') return args.path in files || Object.keys(files).some(name => name.startsWith(args.path + '\\'));
  if (command === 'plugin:fs|read_text_file') return [...new TextEncoder().encode(files[args.path])];
  return null;
}, { shouldMockEvents: true });
// A file's path travels in a header, which the mock does not pass on.
const invoke = window.__TAURI_INTERNALS__.invoke;
window.__TAURI_INTERNALS__.invoke = async (command, args, options) => {
  if (command !== 'plugin:fs|write_text_file') return invoke(command, args, options);
  if (window.failWrite) throw new Error('Access is denied');
  files[decodeURIComponent(options.headers.path)] = new TextDecoder().decode(args);
};
const panel = (id, name, provider, cwd) => [id, { id, name, color: '#4a9eff', status: 'running', config: { agentProvider: provider, panelView: 'chat', cwd, model: '', systemPrompt: '',
  permissionMode: 'default', dangerouslySkipPermissions: false, allowedTools: [], maxBudget: 0, agentMode: false, codex: {} } }];
useInstanceStore.setState({ instances: new Map([panel('one', 'One', 'claude', 'C:\\work\\one'), panel('two', 'Two', 'claude', 'C:\\work\\two'), panel('codex', 'Codex', 'codex', 'C:\\work\\two')]) });
for (const id of ['one', 'two', 'codex']) useLayoutStore.getState().addPanel(id, 'terminal');
Object.assign(window, { layout: useLayoutStore, instances: useInstanceStore, llm: useLlmChatStore, chats: useChatStore, windows, workspaces: useWorkspaceWindowStore });
window.savedWorkspace = 0;
document.addEventListener('keydown', e => { if (e.ctrlKey && e.key === 's') { e.preventDefault(); window.savedWorkspace++; } });

function Dialogs() {
  const [open, setOpen] = useState(null);
  window.openDialog = (name, cwd) => setOpen({ name, cwd });
  return <>
    <ClaudeMdDialog isOpen={open?.name === 'claude-md'} cwd={open?.cwd} onClose={() => setOpen(null)} />
    <SettingsDialog isOpen={open?.name === 'settings'} onClose={() => setOpen(null)} />
  </>;
}
createRoot(document.getElementById('root')).render(<>
  <div style={{ height: '100vh' }}><MosaicLayout /></div>
  <DetachedWindows /><Dialogs />
</>);
