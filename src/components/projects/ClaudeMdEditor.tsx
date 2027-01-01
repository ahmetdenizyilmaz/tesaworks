import { useState } from 'react';
import { useClaudeMd } from '../../hooks/useClaudeMd';
import { Save, X } from 'lucide-react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import rehypeHighlight from 'rehype-highlight';
import { followLink } from '../../lib/openLink';
import type { ProjectInfo } from '../../store/projectStore';

interface ClaudeMdEditorProps {
  project: ProjectInfo;
  onClose: () => void;
}

type ViewMode = 'edit' | 'preview' | 'split';
type TabKind = 'project' | 'user';

export function ClaudeMdEditor({ project, onClose }: ClaudeMdEditorProps) {
  const [viewMode, setViewMode] = useState<ViewMode>('edit');
  const [activeTab, setActiveTab] = useState<TabKind>('project');

  const { files, saving, isDirty, save, edit } = useClaudeMd(project.path);
  const { file, text: content, error, loading } = files[activeTab];
  const dirty = isDirty(activeTab);
  const handleSave = () => void save(activeTab);

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key.toLowerCase() === 's' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      // Ctrl+S would also open "Save workspace".
      e.stopPropagation();
      handleSave();
    }
  };

  const tabBtnStyle = (active: boolean): React.CSSProperties => ({
    padding: '4px 12px',
    fontSize: 12,
    fontWeight: 600,
    border: 'none',
    borderBottom: active ? '2px solid var(--accent)' : '2px solid transparent',
    background: 'transparent',
    color: active ? 'var(--text-primary)' : 'var(--text-muted)',
    cursor: 'pointer',
  });

  const viewBtnStyle = (active: boolean): React.CSSProperties => ({
    padding: '2px 8px',
    fontSize: 11,
    fontWeight: 500,
    border: '1px solid var(--border)',
    borderRadius: 4,
    background: active ? 'var(--accent)' : 'transparent',
    color: active ? '#fff' : 'var(--text-secondary)',
    cursor: 'pointer',
  });

  const textareaStyle: React.CSSProperties = {
    flex: 1,
    resize: 'none',
    border: 'none',
    outline: 'none',
    padding: 16,
    fontFamily: "'JetBrains Mono', 'Fira Code', Consolas, monospace",
    fontSize: 13,
    lineHeight: 1.6,
    background: 'var(--bg-primary)',
    color: 'var(--text-primary)',
    tabSize: 2,
    width: '100%',
    minHeight: 0,
  };

  const previewStyle: React.CSSProperties = {
    flex: 1,
    padding: 16,
    overflow: 'auto',
    fontSize: 13,
    lineHeight: 1.6,
    color: 'var(--text-primary)',
    background: 'var(--bg-primary)',
    minHeight: 0,
  };

  const renderEditor = () => (
    <textarea
      value={content}
      disabled={!file}
      onChange={(e) => edit(activeTab, e.target.value)}
      style={textareaStyle}
      spellCheck={false}
      onKeyDown={handleKeyDown}
    />
  );

  const renderPreview = () => (
    <div style={previewStyle} className="markdown-preview">
      <ReactMarkdown remarkPlugins={[remarkGfm]} rehypePlugins={[rehypeHighlight]}
        components={{ a: ({ href, children }) => <a href={href} onClick={followLink} rel="noreferrer">{children}</a> }}>
        {content}
      </ReactMarkdown>
    </div>
  );

  return (
    <div style={{
      display: 'flex', flexDirection: 'column', height: '100%',
      background: 'var(--bg-surface)', borderRadius: 8,
    }}>
      {/* Header */}
      <div style={{
        display: 'flex', alignItems: 'center', justifyContent: 'space-between',
        padding: '6px 12px', borderBottom: '1px solid var(--border)',
      }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          {/* User / Project tabs */}
          <button style={tabBtnStyle(activeTab === 'user')} onClick={() => setActiveTab('user')}>
            User
          </button>
          <button style={tabBtnStyle(activeTab === 'project')} onClick={() => setActiveTab('project')}>
            Project
          </button>
          <span style={{ fontSize: 11, color: 'var(--text-muted)', marginLeft: 4 }}>
            {file?.path ?? project.path}
          </span>
          {dirty && <span style={{ fontSize: 11, color: 'var(--warning)' }}>Modified</span>}
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
          {/* View mode toggles */}
          <div style={{ display: 'flex', gap: 2, marginRight: 8 }}>
            <button style={viewBtnStyle(viewMode === 'edit')} onClick={() => setViewMode('edit')}>
              Edit
            </button>
            <button style={viewBtnStyle(viewMode === 'preview')} onClick={() => setViewMode('preview')}>
              Preview
            </button>
            <button style={viewBtnStyle(viewMode === 'split')} onClick={() => setViewMode('split')}>
              Split
            </button>
          </div>

          <button
            className="btn btn-sm btn-primary"
            onClick={handleSave}
            disabled={saving || !dirty}
            style={{ display: 'flex', alignItems: 'center', gap: 4 }}
          >
            <Save size={12} />
            {saving ? 'Saving...' : 'Save'}
          </button>
          <button
            onClick={onClose}
            style={{ background: 'none', border: 'none', color: 'var(--text-muted)', cursor: 'pointer', padding: 4 }}
          >
            <X size={16} />
          </button>
        </div>
      </div>

      {error && <p role="alert" style={{ margin: 0, padding: '6px 12px', fontSize: 12, color: 'var(--error, #ff6b6b)' }}>{error}</p>}
      {/* Content area */}
      {loading ? (
        <div style={{ padding: 16, color: 'var(--text-muted)', textAlign: 'center' }}>Loading...</div>
      ) : viewMode === 'edit' ? (
        renderEditor()
      ) : viewMode === 'preview' ? (
        renderPreview()
      ) : (
        <div style={{ display: 'flex', flex: 1, minHeight: 0 }}>
          <div style={{ flex: 1, display: 'flex', flexDirection: 'column', borderRight: '1px solid var(--border)' }}>
            {renderEditor()}
          </div>
          <div style={{ flex: 1, display: 'flex', flexDirection: 'column' }}>
            {renderPreview()}
          </div>
        </div>
      )}
    </div>
  );
}
