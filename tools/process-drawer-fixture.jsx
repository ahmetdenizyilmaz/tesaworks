import React from 'react';
import { createRoot } from 'react-dom/client';
import { mockIPC, mockWindows } from '@tauri-apps/api/mocks';
import { MosaicLayout } from '../src/components/layout/MosaicLayout';
import { TabBar } from '../src/components/tabs/TabBar';
import { StatusBar } from '../src/components/statusbar/StatusBar';
import { ProcessDrawer } from '../src/components/processes/ProcessDrawer';
import { useLayoutStore } from '../src/store/layoutStore';
import { usePluginStore } from '../src/store/pluginStore';
import { registerBuiltins } from '../src/lib/builtinPlugins';
import { createPluginPanel } from '../src/lib/newSessionActions';
import { useProcessStore } from '../src/lib/processes';
import '../src/styles/global.css';
import '../src/styles/mosaic.css';

window.calls = [];
window.processes = [];
window.refuse = new Set();
mockWindows('main');
mockIPC(async (command, args) => {
  window.calls.push({ command, args });
  if (command === 'processes_list') return structuredClone(window.processes);
  if (command === 'process_stop') {
    if (window.refuse.has(args.pid)) throw 'Windows did not stop this process.';
    const found = window.processes.some(p => p.pid === args.pid && p.started === args.started);
    window.processes = window.processes.filter(p => p.pid !== args.pid);
    return found;
  }
  return null;
}, { shouldMockEvents: true });
registerBuiltins();
window.panels = ['Website fable', 'Shop server'].map(title => {
  createPluginPanel('notepad');
  const id = useLayoutStore.getState().activeTabId;
  usePluginStore.setState(s => ({ instances: new Map(s.instances).set(id, { ...s.instances.get(id), title }) }));
  return id;
});
window.layout = useLayoutStore;
window.store = useProcessStore;
window.shown = 0;
createRoot(document.getElementById('root')).render(<React.StrictMode>
  <div style={{ height: '100vh', display: 'flex', flexDirection: 'column' }}>
    <TabBar /><div style={{ flex: 1, minHeight: 0, position: 'relative' }}><MosaicLayout /></div>
    <ProcessDrawer onShowPanels={() => { window.shown++; }} /><StatusBar />
  </div>
</React.StrictMode>);
