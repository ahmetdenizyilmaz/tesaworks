import { useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { Pencil, Plus } from 'lucide-react';
import { useBoard, type BoardTag } from './useBoard';
import './board.css';

export function TagEditor({
  tag,
  onSaved,
  onCancel,
}: {
  tag?: BoardTag;
  onSaved: (id: number) => void;
  onCancel: () => void;
}) {
  const [name, setName] = useState(tag?.name ?? '');
  const [description, setDescription] = useState(tag?.description ?? '');
  const [error, setError] = useState(''),
    [saving, setSaving] = useState(false);
  return (
    <form
      className="board-tag-form"
      aria-label={tag ? 'Edit board tab' : 'New board tab'}
      onSubmit={async (event) => {
        event.preventDefault();
        if (saving) return;
        setSaving(true);
        setError('');
        try {
          onSaved(
            await invoke<number>('board_save_tag', {
              id: tag?.id ?? null,
              name: name.trim(),
              description: description.trim(),
            }),
          );
        } catch (e) {
          setError(String(e));
          setSaving(false);
        }
      }}
    >
      <label>
        Tab name
        <input
          autoFocus
          required
          maxLength={64}
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="e.g. Review"
        />
      </label>
      <label>
        What should agents post here?
        <textarea
          required
          maxLength={1000}
          rows={3}
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          placeholder="Describe when an agent should use this tag."
        />
      </label>
      {error && <p role="alert">{error}</p>}
      <div>
        <button type="button" className="btn btn-secondary" disabled={saving} onClick={onCancel}>
          Cancel
        </button>
        <button className="btn btn-primary" disabled={saving || !name.trim() || !description.trim()}>
          {saving ? 'Saving…' : 'Save tab'}
        </button>
      </div>
    </form>
  );
}

export function BoardSettings() {
  const { board, error, refresh } = useBoard();
  const [editing, setEditing] = useState<number | 'new' | null>(null);
  return (
    <section className="board-settings">
      <h3>Agent Board tabs</h3>
      <p>Agents use the tab name as a tag. The description tells them which files belong here.</p>
      {error && (
        <p role="alert">
          {error} <button onClick={refresh}>Retry</button>
        </p>
      )}
      {board?.tags.map((tag) => (
        <div className="board-setting-row" key={tag.id}>
          {editing === tag.id ? (
            <TagEditor
              tag={tag}
              onCancel={() => setEditing(null)}
              onSaved={() => {
                setEditing(null);
                void refresh();
              }}
            />
          ) : (
            <>
              <div>
                <strong>{tag.name}</strong>
                <p>{tag.description}</p>
              </div>
              <button aria-label={'Edit ' + tag.name} onClick={() => setEditing(tag.id)}>
                <Pencil size={15} />
              </button>
            </>
          )}
        </div>
      ))}
      {editing === 'new' ? (
        <TagEditor
          onCancel={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            void refresh();
          }}
        />
      ) : (
        <button className="btn btn-secondary" onClick={() => setEditing('new')}>
          <Plus size={15} /> Add tab
        </button>
      )}
    </section>
  );
}
