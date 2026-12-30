import { useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { open } from '@tauri-apps/plugin-dialog';
import { useComputerControl } from '../../store/computerControlStore';

export function ComputerSettings() {
  const status = useComputerControl(s => s.status);
  const [error, setError] = useState('');
  if (!status) return <div className="form-hint">Loading…</div>;
  const save = async (enabled: boolean, folder: string) => {
    setError('');
    try { await invoke('computer_control_configure', { enabled, folder }); } catch (e) { setError(String(e)); }
  };
  const choose = async () => {
    const folder = await open({ directory: true, title: 'Choose the desktop controller folder' });
    if (typeof folder === 'string') await save(status.enabled, folder);
  };
  return (
    <div>
      <div className="form-group">
        <label className="form-checkbox-label">
          <input type="checkbox" checked={status.enabled} onChange={e => void save(e.target.checked, status.folder)} />
          Let agents ask to use this computer
        </label>
        <div className="form-hint">
          Claude, Codex, OpenCode and Antigravity panels can then ask to see the screen, click and type. You approve every request,
          and only one panel has control at a time. The controller runs only while it is in use. Restart open panels to give them the new tools.
        </div>
      </div>
      <div className="form-group">
        <label>Desktop controller folder</label>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
          <code style={{ flex: 1, overflowWrap: 'anywhere', fontSize: 12 }}>{status.folder || 'Not set'}</code>
          <button type="button" className="btn btn-secondary" onClick={() => void choose()}>Choose…</button>
        </div>
        {!status.found && <div className="form-hint" role="status">The controller was not found in this folder. It should contain agent\mcp_bridge.py and .venv.</div>}
      </div>
      <div className="form-hint">
        For Antigravity chat panels, also go to Settings → Antigravity → Panel messaging and press Apply once with “Let chat panels call the listed tools” ticked.
      </div>
      {error && <p role="alert" style={{ color: 'var(--error, #ff6b6b)', fontSize: 12 }}>{error}</p>}
    </div>
  );
}
