// Settings -> Claude tools, with a pretended list of tool servers. No real settings are read.
import React from 'react';
import { createRoot } from 'react-dom/client';
import { mockIPC, mockWindows } from '@tauri-apps/api/mocks';
import { SettingsDialog } from '../src/components/dialogs/SettingsDialog';
import { MosaicLayout } from '../src/components/layout/MosaicLayout';
import { useInstanceStore } from '../src/store/instanceStore';
import { useLayoutStore } from '../src/store/layoutStore';
import { useGroupStore } from '../src/store/groupStore';
import { serializeWorkspace, deserializeWorkspace } from '../src/lib/workspaceSerializer';
import '../src/styles/global.css';
import '../src/styles/mosaic.css';
import '../src/styles/chat.css';

window.calls = [];
window.tools = [
  { name: 'colab-mcp', folder: 'C:/work/voice', limited: false, target: 'uvx git+https://example.com/colab' },
  { name: 'tickets', folder: null, limited: false, target: 'https://tickets.example.com/mcp' },
];
mockWindows('main');
mockIPC(async (command, args) => {
  window.calls.push({ command, args });
  if (command === 'claude_tools_list') return window.tools;
  if (command === 'claude_tools_limit') {
    if (window.failLimit) throw new Error(window.failLimit);
    return window.tools = window.tools.map(tool => tool.name === args.name && tool.folder === args.folder ? { ...tool, limited: args.limited } : tool);
  }
  if (command === 'pty_capabilities') return { windowsPty: { backend: 'conpty', buildNumber: 26200 } };
  if (command === 'list_slash_commands' || command === 'list_project_files') return [];
  return null;
}, { shouldMockEvents: true });
const panel = (id, name, config = {}) => [id, { id, name, color: '#4a9eff', status: 'starting', config: { agentProvider: 'claude', panelView: 'chat', cwd: 'C:/work/voice', model: '', systemPrompt: '',
  permissionMode: 'default', dangerouslySkipPermissions: false, allowedTools: [], maxBudget: 0, agentMode: false, ...config } }];
useInstanceStore.setState({ instances: new Map([panel('train', 'Voice train', { panelView: 'terminal' }), panel('other', 'Other chat'),
  panel('codex', 'Codex panel', { agentProvider: 'codex' }), panel('closed', 'Closed panel')]) });
const group = useGroupStore.getState().createGroup(null, 'Speech');
useLayoutStore.getState().addPanel(group, 'group');
useGroupStore.setState(s => ({ groups: new Map(s.groups).set(group, { ...s.groups.get(group), childIds: ['train'] }) }));
useLayoutStore.getState().addPanel('other', 'terminal');
useLayoutStore.getState().addPanel('codex', 'terminal');
Object.assign(window, { instances: useInstanceStore, groups: useGroupStore, group,
  reopen: () => deserializeWorkspace(JSON.parse(JSON.stringify(serializeWorkspace()))) });
createRoot(document.getElementById('root')).render(<div style={{ height: '100vh' }}><MosaicLayout /><SettingsDialog isOpen onClose={() => {}} /></div>);
