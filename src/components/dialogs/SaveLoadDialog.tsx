import React, { useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { open, save } from '@tauri-apps/plugin-dialog';
import { loadWorkspaceFile, workspaceFile } from '../../lib/workspaceFile';

interface SaveLoadDialogProps {
  isOpen: boolean;
  onClose: () => void;
  mode: 'save' | 'load';
}

export const SaveLoadDialog: React.FC<SaveLoadDialogProps> = ({ isOpen, onClose, mode }) => {
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  if (!isOpen) return null;

  const handleSave = async () => {
    try {
      const path = await save({
        filters: [{ name: 'Workspace', extensions: ['ady'] }],
        defaultPath: 'workspace.ady',
      });
      if (!path) return;

      await invoke('session_save_ady', { path, content: workspaceFile() });
      setStatus('Workspace saved successfully.');
      setError(null);
    } catch (err) {
      console.error('Failed to save workspace:', err);
      setError(String(err));
      setStatus(null);
    }
  };

  const handleLoad = async () => {
    try {
      const path = await open({
        filters: [{ name: 'Workspace', extensions: ['ady'] }],
        multiple: false,
      });
      if (!path) return;

      const raw = await invoke<string>('session_load_ady', { path: path as string });
      loadWorkspaceFile(raw);

      setStatus('Workspace loaded successfully.');
      setError(null);
    } catch (err) {
      console.error('Failed to load workspace:', err);
      setError(String(err));
      setStatus(null);
    }
  };

  return (
    <div className="dialog-overlay" onClick={onClose}>
      <div className="dialog" onClick={(e) => e.stopPropagation()}>
        <h2>{mode === 'save' ? 'Save Workspace' : 'Load Workspace'}</h2>

        <p style={{ color: 'var(--text-secondary)', fontSize: 13, marginBottom: 16 }}>
          {mode === 'save'
            ? 'Save the current workspace layout, instances, and settings to an .ady file.'
            : 'Load a workspace from an .ady file. This will create new instances with the saved configuration.'}
        </p>

        {status && (
          <div style={{ color: 'var(--success)', fontSize: 13, marginBottom: 12 }}>
            {status}
          </div>
        )}

        {error && (
          <div style={{ color: 'var(--error)', fontSize: 13, marginBottom: 12 }}>
            Error: {error}
          </div>
        )}

        <div className="dialog-actions">
          <button className="btn btn-secondary" onClick={onClose}>
            {status ? 'Done' : 'Cancel'}
          </button>
          <button
            className="btn btn-primary"
            onClick={mode === 'save' ? handleSave : handleLoad}
          >
            {mode === 'save' ? 'Save...' : 'Load...'}
          </button>
        </div>
      </div>
    </div>
  );
};
