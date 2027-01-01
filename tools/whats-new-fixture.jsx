// Served only by tools/test-whats-new.mjs.
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { mockIPC } from '@tauri-apps/api/mocks';
import { WhatsNewDialog } from '../src/components/menubar/WhatsNewDialog';
import { AboutDialog } from '../src/components/menubar/AboutDialog';
import { RELEASES } from '../src/lib/changelog';
import '../src/styles/global.css';
import '../src/styles/themes.css';

mockIPC(() => null, { shouldMockEvents: true });
window.releases = RELEASES;
function App() {
  const [about, setAbout] = useState(window.extra === 'about'), [busy, setBusy] = useState(window.extra === 'busy');
  window.setBusy = setBusy;
  return <><WhatsNewDialog /><AboutDialog isOpen={about} onClose={() => setAbout(false)} />{busy && <div className="dialog-overlay" />}</>;
}
createRoot(document.getElementById('root')).render(<React.StrictMode><App /></React.StrictMode>);
window.ready = true;
