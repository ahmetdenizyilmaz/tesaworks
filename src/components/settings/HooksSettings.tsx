import { useCallback, useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { homeDir, join } from '@tauri-apps/api/path';
import { exists, readTextFile } from '@tauri-apps/plugin-fs';
import { FileCog, RefreshCw } from 'lucide-react';
import { claudeHooks, type ClaudeHook } from '../../lib/claudeHooks';

/** Claude Code's hooks, as they are. They are edited in its own settings file. */
export function HooksSettings() {
  const [hooks, setHooks] = useState<ClaudeHook[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      const file = await join(await homeDir(), '.claude', 'settings.json');
      setHooks(await exists(file) ? claudeHooks(JSON.parse(await readTextFile(file))) : []);
    } catch (reason) {
      setHooks([]);
      setError(`Could not read the Claude settings: ${String(reason)}`);
    }
  }, []);
  useEffect(() => { void load(); }, [load]);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      <div className="form-group">
        <label className="form-label">Claude hooks</label>
        <p className="form-hint">
          Commands that Claude Code runs on its own at certain moments, for every project. Change them with <code>/hooks</code> in
          a Claude terminal or in the settings file.
        </p>
      </div>
      <div role="list" aria-label="Claude hooks" style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
        {hooks?.map((hook, index) => (
          <div key={index} role="listitem" style={{ display: 'flex', alignItems: 'baseline', gap: 8, padding: '6px 8px', background: 'var(--bg-elevated)', border: '1px solid var(--border)', borderRadius: 6 }}>
            <span style={{ fontSize: 11, padding: '1px 6px', borderRadius: 4, background: 'rgba(74,158,255,0.15)', color: 'var(--accent)', fontWeight: 600, whiteSpace: 'nowrap' }}>{hook.event}</span>
            {hook.matcher && <span style={{ fontSize: 11, color: 'var(--text-muted)', fontFamily: 'monospace' }}>{hook.matcher}</span>}
            <span style={{ flex: 1, fontFamily: 'monospace', fontSize: 12, overflowWrap: 'anywhere' }}>{hook.command}</span>
          </div>
        ))}
        {hooks?.length === 0 && !error && <div style={{ color: 'var(--text-muted)', fontSize: 12 }}>No hooks are set up.</div>}
      </div>
      {error && <p role="alert" style={{ margin: 0, fontSize: 12, color: 'var(--error, #ff6b6b)' }}>{error}</p>}
      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
        <button className="btn btn-secondary" onClick={() => void load()} style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}><RefreshCw size={13} /> Refresh</button>
        <button className="btn btn-primary" onClick={() => void invoke('open_claude_settings').catch((reason) => setError(String(reason)))}
          style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}><FileCog size={13} /> Open settings file</button>
      </div>
    </div>
  );
}
