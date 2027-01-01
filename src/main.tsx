import './lib/brandMigration'; // must run before any store hydrates
import './lib/changelog'; // must run before any store saves: tells a new installation from an update
import './styles/codex.css';
import './styles/opencode.css';
import './styles/antigravity.css';
import { initCodexBridge } from './lib/codexBridge';
import { initOpenCodeBridge } from './lib/opencodeBridge';
import { initAntigravityBridge } from './lib/antigravityBridge';
import React from 'react';
import ReactDOM from 'react-dom/client';
import { AuthGate } from './auth/AuthGate';
import App from './App';
import { officeReady } from './lib/officeStorage';
import { initStreamBridge } from './lib/streamBridge';
import { startCliUpdates } from './lib/cliUpdates';
import { findLivePanels } from './lib/rejoin';
import { useSettingsStore } from './store/settingsStore';
import { initPanelBus } from './lib/panelBus';
import { initHeldMessages } from './lib/heldMessages';
import { initOfficeTalk } from './lib/officeTalk';
import { initLaunchBridge } from './lib/launchBridge';
import { initThemeManager } from './lib/themeManager';
import { initLanBridge } from './store/lanStore';
import { initTerminalSharing } from './lib/terminalSharing';
import './styles/global.css';
import './styles/themes.css';
import './styles/terminal.css';
import './styles/chat.css';
import './styles/mosaic.css';

// Register global callbacks for Rust → JS stream data delivery
initStreamBridge();
initPanelBus();
initHeldMessages();
initOfficeTalk();
void initCodexBridge();
initOpenCodeBridge();
initAntigravityBridge();
initLaunchBridge();
initThemeManager();
void initLanBridge();
void initTerminalSharing();

// Agents that outlived a crashed page must be known before panels are restored,
// and their CLIs must not be replaced while they run.
const live = findLivePanels().then(running => {
  if (!running) startCliUpdates(useSettingsStore.getState().settings.autoUpdateClis);
});

// Workspace restore remaps Office profiles. Wait for the local game first.
void Promise.all([officeReady, live]).then(() => ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <AuthGate>
      <App />
    </AuthGate>
  </React.StrictMode>,
));
