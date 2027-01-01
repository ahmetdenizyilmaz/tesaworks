// One of two real, isolated computers (lan_validation). Real panel list, folders and connection.
import React from 'react';
import { createRoot } from 'react-dom/client';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { LanPairRequestDialog } from '../src/components/lan/LanPairRequestDialog';
import { NetworkSettings } from '../src/components/settings/NetworkSettings';
import { TabBar } from '../src/components/tabs/TabBar';
import { MosaicLayout } from '../src/components/layout/MosaicLayout';
import { initPanelBus, panelsRestored } from '../src/lib/panelBus';
import { initLanBridge, useLanStore } from '../src/store/lanStore';
import { ensurePanelAtLevel, useGroupStore } from '../src/store/groupStore';
import { useInstanceStore } from '../src/store/instanceStore';
import { useLayoutStore } from '../src/store/layoutStore';
import '../src/styles/global.css';
import '../src/styles/mosaic.css';
import '../src/styles/chat.css';

const groups = () => useGroupStore.getState();
const errors = [], connected = [];
await listen('lan-error', event => errors.push(event.payload));
await listen('lan-state', event => {
  const now = event.payload.peers.some(peer => peer.connected);
  if (connected.at(-1) !== now) connected.push(now);
});
window.fixture = {
  invoke, errors, connected, lan: () => useLanStore.getState(), groups,
  layout: () => useLayoutStore.getState(),
  folder(name, parent = null) {
    const id = groups().createGroup(parent, name);
    ensurePanelAtLevel(id, parent, 'group');
    return id;
  },
  panel(name, parent = null, panelView = 'chat') {
    const id = useInstanceStore.getState().addInstance({ agentProvider: 'claude', cwd: 'C:/fixture', panelView, model: 'test', allowedTools: [],
      permissionMode: 'default', dangerouslySkipPermissions: false, systemPrompt: '', maxBudget: 0, agentMode: false }, name);
    ensurePanelAtLevel(id, parent, 'terminal');
    return id;
  },
  /** What is shown here of the other computer, by name. */
  tree() {
    const shown = groups().groups, peers = useLanStore.getState().status?.peers ?? [];
    const name = id => peers.flatMap(peer => peer.panels).find(panel => id.endsWith(`:${panel.id}`))?.name;
    const read = id => shown.has(id) ? [shown.get(id).name, shown.get(id).childIds.map(read)] : name(id) ?? '?';
    return [...shown.values()].filter(group => group.remotePeerId && !group.parentId).map(group => read(group.id));
  },
};
initPanelBus();
panelsRestored();
void initLanBridge();

function Fixture() {
  const [view, setView] = React.useState('');
  window.fixture.show = setView;
  return <div style={{ height: '100vh', display: 'flex', flexDirection: 'column' }}>
    {view === 'panels' && <><TabBar /><div style={{ flex: 1, minHeight: 0 }}><MosaicLayout /></div></>}
    {view === 'settings' && <NetworkSettings />}
    <LanPairRequestDialog />
  </div>;
}
createRoot(document.getElementById('root')).render(<Fixture />);
