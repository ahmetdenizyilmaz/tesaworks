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
          and only one panel has control at a time. If it needs something from you, such as a code from your phone, a small window asks for it.
          The controller runs only while it is in use. Restart open panels to give them the new tools.
        </div>
      </div>
      <div className="form-group">
        <label>Desktop controller</label>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
          {status.folder
            ? <code style={{ flex: 1, overflowWrap: 'anywhere', fontSize: 12 }}>{status.folder}</code>
            : <span style={{ flex: 1, fontSize: 13 }}>{status.builtIn ? 'Built-in, ready' : 'Not included in this development build'}</span>}
          {status.folder && status.builtIn && <button type="button" className="btn btn-secondary" onClick={() => void save(status.enabled, '')}>Use built-in</button>}
          <button type="button" className="btn btn-secondary" onClick={() => void choose()}>{status.folder ? 'Change…' : 'Use my own copy…'}</button>
        </div>
        {status.folder
          ? !status.found && <div className="form-hint" role="status">
              The controller was not found in this folder{status.builtIn ? ', so the built-in one is used' : ''}. It should contain agent\mcp_bridge.py and .venv.
            </div>
          : status.builtIn && <div className="form-hint">Nothing to install. It is unpacked the first time an agent uses it, which takes a few seconds.</div>}
      </div>
      <div className="form-hint">
        For Antigravity chat panels, also go to Settings → Antigravity → Panel messaging and press Apply once with “Let chat panels call the listed tools” ticked.
      </div>
      {error && <p role="alert" style={{ color: 'var(--error, #ff6b6b)', fontSize: 12 }}>{error}</p>}
    </div>
  );
}
