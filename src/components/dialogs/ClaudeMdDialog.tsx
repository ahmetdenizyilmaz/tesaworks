import { useEffect, useState } from 'react';
import { useClaudeMd } from '../../hooks/useClaudeMd';

interface ClaudeMdDialogProps {
  isOpen: boolean;
  onClose: () => void;
  /** The focused panel's folder. */
  cwd?: string;
}

export function ClaudeMdDialog({ isOpen, onClose, cwd }: ClaudeMdDialogProps) {
  const [tab, setTab] = useState<'project' | 'user'>('project');
  const [mode, setMode] = useState<'edit' | 'preview'>('edit');
  const { files, saving, isDirty, save, edit } = useClaudeMd(cwd, isOpen);
  const dirty = { project: isDirty('project'), user: isDirty('user') };
  const { file, text: content, error, loading, broken } = files[tab];
  const noProject = tab === 'project' && !loading && !file && !broken;

  useEffect(() => {
    if (!isOpen) return;
    const handleKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        // Ctrl+S would also open "Save workspace" behind this dialog.
        e.stopPropagation();
        void save(tab);
      }
    };
    document.addEventListener('keydown', handleKey, true);
    return () => document.removeEventListener('keydown', handleKey, true);
  });

  if (!isOpen) return null;

  return (
    <div className="dialog-overlay" onClick={() => { if (!dirty.project && !dirty.user) onClose(); }}>
      <div
        className="dialog"
        style={{ width: '90vw', maxWidth: 900, height: '85vh', maxHeight: '85vh' }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="dialog-header">
          <h2 className="dialog-title">
            CLAUDE.md Editor
            {(dirty.project || dirty.user) && <span style={{ color: 'var(--warning)', marginLeft: 8, fontSize: 12 }}>unsaved</span>}
          </h2>
          <button className="dialog-close-btn" onClick={onClose}>&times;</button>
        </div>

        <div className="dialog-tabs">
          <button className={`dialog-tab ${tab === 'project' ? 'dialog-tab-active' : ''}`} onClick={() => setTab('project')}>
            Project {dirty.project && '\u25CF'}
          </button>
          <button className={`dialog-tab ${tab === 'user' ? 'dialog-tab-active' : ''}`} onClick={() => setTab('user')}>
            User (~/.claude) {dirty.user && '\u25CF'}
          </button>
        </div>

        <div style={{ display: 'flex', gap: 4, padding: '8px 20px 0', borderBottom: '1px solid var(--border)' }}>
          <button className={`btn btn-sm ${mode === 'edit' ? 'btn-primary' : 'btn-secondary'}`} onClick={() => setMode('edit')}>Edit</button>
          <button className={`btn btn-sm ${mode === 'preview' ? 'btn-primary' : 'btn-secondary'}`} onClick={() => setMode('preview')}>Preview</button>
        </div>

        <div className="dialog-body" style={{ flex: 1, overflow: 'hidden', padding: 0 }}>
          {noProject ? (
            <p className="form-hint" style={{ padding: 16 }}>Click a panel first, then open this editor to edit the CLAUDE.md of its folder.</p>
          ) : mode === 'edit' ? (
            <textarea
              aria-label={`${tab === 'project' ? 'Project' : 'User'} CLAUDE.md`}
              value={content}
              disabled={!file}
              onChange={(e) => edit(tab, e.target.value)}
              style={{
                width: '100%',
                height: '100%',
                background: 'var(--bg-primary)',
                color: 'var(--text-primary)',
                border: 'none',
                padding: 16,
                fontFamily: "'JetBrains Mono', monospace",
                fontSize: 13,
                resize: 'none',
                outline: 'none',
              }}
              placeholder={`# ${tab === 'project' ? 'Project' : 'User'} CLAUDE.md\n\nAdd instructions here...`}
            />
          ) : (
            <div style={{ padding: 16, overflowY: 'auto', height: '100%' }}>
              <pre style={{ whiteSpace: 'pre-wrap', fontFamily: "'JetBrains Mono', monospace", fontSize: 13, color: 'var(--text-primary)' }}>
                {content || 'No content'}
              </pre>
            </div>
          )}
        </div>

        {error && <p role="alert" style={{ margin: 0, padding: '8px 20px 0', fontSize: 12, color: 'var(--error, #ff6b6b)' }}>{error}</p>}
        <div className="dialog-footer">
          <span style={{ fontSize: 11, color: 'var(--text-muted)', marginRight: 'auto' }}>
            {file?.path}
          </span>
          <button className="btn btn-secondary" onClick={onClose}>{dirty.project || dirty.user ? 'Discard' : 'Close'}</button>
          <button className="btn btn-primary" onClick={() => void save(tab)} disabled={!dirty[tab] || saving}>
            {saving ? 'Saving…' : 'Save'}
          </button>
        </div>
      </div>
    </div>
  );
}
