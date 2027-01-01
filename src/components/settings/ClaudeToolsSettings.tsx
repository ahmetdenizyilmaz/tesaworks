import { useCallback, useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { useInstanceStore } from '../../store/instanceStore';
import { getPanelLocations, useGroupStore } from '../../store/groupStore';
import type { ClaudeInstance } from '../../types/instance';
import './claudeTools.css';

interface ClaudeTool { name: string; folder: string | null; limited: boolean; target: string }

const isClaude = (inst: ClaudeInstance) => !inst.config.llmConfig && (inst.config.agentProvider ?? 'claude') === 'claude';

/** Claude starts every tool server of its settings in every session. Here each
 * one can be kept to the panels that need it. */
export function ClaudeToolsSettings() {
  const [tools, setTools] = useState<ClaudeTool[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const instances = useInstanceStore(s => s.instances);
  const groups = useGroupStore(s => s.groups);
  const load = useCallback(async () => {
    try { setTools(await invoke<ClaudeTool[]>('claude_tools_list')); setError(''); }
    catch (reason) { setTools([]); setError(String(reason)); }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const limit = async (tool: ClaudeTool, limited: boolean) => {
    if (busy || tool.limited === limited) return;
    setBusy(true); setError('');
    try { setTools(await invoke<ClaudeTool[]>('claude_tools_limit', { name: tool.name, folder: tool.folder, limited })); }
    catch (reason) { await load(); setError(String(reason)); }
    finally { setBusy(false); }
  };
  const choose = (id: string, name: string, on: boolean) => {
    const inst = useInstanceStore.getState().instances.get(id);
    if (!inst) return;
    const others = (inst.config.claudeTools ?? []).filter(tool => tool !== name);
    useInstanceStore.getState().updateInstance(id, { config: { ...inst.config, claudeTools: on ? [...others, name] : others } });
  };

  const places = getPanelLocations();
  const panels = [...instances.values()].filter(inst => isClaude(inst) && places.has(inst.id))
    .sort((a, b) => a.name.localeCompare(b.name));
  const group = (id: string) => groups.get(places.get(id) ?? '')?.name;

  return <section className="claude-tools" aria-label="Claude tools">
    <div className="form-group">
      <label className="form-label">Claude tools</label>
      <p className="form-hint">Claude starts each tool server (MCP) from its settings again in every panel. Keep one that only a few panels
        need to <strong>Only these panels</strong>: the others then need less memory and processor time.</p>
    </div>
    {error && <p role="alert" className="claude-tools-error">{error}</p>}
    {!tools && <p className="form-hint">Reading Claude's settings…</p>}
    {tools?.length === 0 && !error && <p className="form-hint">No tool servers are set up in Claude's own settings.</p>}
    {tools?.map(tool => {
      const chosen = panels.filter(inst => inst.config.claudeTools?.includes(tool.name));
      const key = `${tool.folder ?? ''}:${tool.name}`;
      return <fieldset key={key} className="claude-tool" disabled={busy}>
        <legend>{tool.name}</legend>
        <p className="claude-tool-target" title={tool.target}>{tool.target}</p>
        <label><input type="radio" name={key} checked={!tool.limited} onChange={() => void limit(tool, false)} />
          {tool.folder ? <>Every panel in <code>{tool.folder}</code></> : 'Every panel'}</label>
        <label><input type="radio" name={key} checked={tool.limited} onChange={() => void limit(tool, true)} /> Only these panels</label>
        {tool.limited && <div className="claude-tool-panels" role="group" aria-label={`Panels with ${tool.name}`}>
          {panels.map(inst => <label key={inst.id}>
            <input type="checkbox" checked={chosen.includes(inst)} onChange={event => choose(inst.id, tool.name, event.target.checked)} />
            <span>{inst.name}{group(inst.id) && <small> · {group(inst.id)}</small>}</span>
          </label>)}
          {!panels.length && <p className="form-hint">There are no Claude panels in this workspace.</p>}
          {panels.length > 0 && !chosen.length && <p role="status" className="form-hint">No panel has it now. Choose at least one to use it.</p>}
        </div>}
      </fieldset>;
    })}
    <p className="form-hint">A panel gets its tools when it starts. Panels that are open keep theirs until you restart them or they sleep and wake.
      While a server is limited, Claude outside TesaWorks does not see it. <strong>Every panel</strong> puts it back as it was.</p>
  </section>;
}
