import { invoke } from '@tauri-apps/api/core';
import { useInstanceStore } from '../store/instanceStore';
import { useLayoutStore } from '../store/layoutStore';
import { useCodexStore } from '../store/codexStore';
import { useChatStore } from '../store/chatStore';
import { useOpenCodeStore } from '../store/opencodeStore';
import { useAntigravityStore } from '../store/antigravityStore';
import { usePanelHibernationStore, isPanelSuspended, type PanelPreview } from '../store/panelHibernationStore';
import { readTerminalPreview } from './terminalSharing';
import { panelWorkState } from './panelWorkState';
import { hasPanelDraft } from '../hooks/usePanelDraft';
import { heldMessages } from './heldMessages';
import { idleTime, isPanelViewed, panelActivityRevision, setIdleTime, touchPanel } from './panelActivityClock';
import { canAutoHibernate, normalizeHibernation, supportsHibernation } from './panelHibernationPolicy';

const operations = new Map<string, Promise<void>>();
export const UNUSED_PANEL_MINUTES = 30;
export interface HibernateUnusedResult { hibernated: number; skipped: number; failed: number }
let unusedOperation: Promise<HibernateUnusedResult> | undefined;

/** An agent panel of this computer that runs and is able to sleep. */
export function canEverSleep(id: string): boolean {
  const inst = useInstanceStore.getState().instances.get(id);
  return !!inst && supportsHibernation(inst) && !inst.config.fork?.openingMessage && !normalizeHibernation(inst.hibernation).sleeping
    && !['remote', 'computer', 'widget', 'plugin', 'group'].includes(useLayoutStore.getState().panelTypes[id])
    // Waking must lead back to the same conversation.
    && !(inst.config.agentProvider === 'antigravity' && inst.config.panelView === 'terminal' && !inst.antigravityConversationId);
}

/** Unsent text in a chat panel, or a message from another panel that waits. */
export function hasOpenText(id: string) { return hasPanelDraft(id) || heldMessages(id) > 0; }

function isIdleCandidate(id: string, minutes: number): boolean {
  if (!canEverSleep(id) || usePanelHibernationStore.getState().phases[id]) return false;
  return canAutoHibernate({ enabledMinutes: minutes, idleMs: idleTime(id),
    focused: isPanelViewed(id), hasDraft: hasOpenText(id), ...panelWorkState(id),
    starting: useInstanceStore.getState().instances.get(id)!.status === 'starting', sleeping: false });
}

/** Unused long enough, as far as the page can tell. */
export function idlePanelIds(minutes = UNUSED_PANEL_MINUTES): string[] {
  return [...useInstanceStore.getState().instances.keys()].filter(id => isIdleCandidate(id, minutes));
}

/** Rust names these (`Awake` in hibernation.rs); `recent` is added here. */
export type AwakeReason = 'working' | 'question' | 'draft' | 'message' | 'planned' | 'server' | 'program' | 'unclear' | 'recent';

/** Which of these quiet panels must stay awake. Rust looks at what their
 * terminals show and at the programs that would end with them. */
export async function keepingAwake(ids: string[], minutes: number): Promise<Record<string, AwakeReason>> {
  if (!ids.length) return {};
  const found = await invoke<Record<string, AwakeReason> | null>('panels_keeping_awake', { ids, minutes }) ?? {};
  // A screen that says nothing is fine if the agent itself reports that it rests.
  for (const id of ids) if (found[id] === 'unclear' && panelWorkState(id).knownIdle) delete found[id];
  return found;
}

/** All running agent panels: those that could sleep now, and why the others do not. */
export async function panelRest(minutes = UNUSED_PANEL_MINUTES): Promise<{ ready: string[]; awake: Record<string, AwakeReason> }> {
  const quiet = idlePanelIds(minutes), awake = await keepingAwake(quiet, minutes);
  for (const id of useInstanceStore.getState().instances.keys()) {
    if (!canEverSleep(id) || quiet.includes(id)) continue;
    awake[id] = panelWorkState(id).busy ? 'working' : heldMessages(id) > 0 ? 'message' : hasPanelDraft(id) ? 'draft' : 'recent';
  }
  return { ready: quiet.filter(id => !awake[id]), awake };
}

/** One-off cleanup, independent of the automatic hibernation setting. */
export function hibernateUnusedPanels(): Promise<HibernateUnusedResult> {
  if (unusedOperation) return unusedOperation;
  unusedOperation = Promise.resolve().then(async () => {
    const result: HibernateUnusedResult = { hibernated: 0, skipped: 0, failed: 0 };
    for (const id of (await panelRest()).ready) {
      try {
        // Recheck each panel at execution time: a turn, draft or focus change
        // can happen while another panel's preview is being saved.
        await hibernatePanel(id, true, UNUSED_PANEL_MINUTES);
        if (useInstanceStore.getState().instances.get(id)?.hibernation?.sleeping) result.hibernated++;
        else result.skipped++;
      } catch { result.failed++; }
    }
    return result;
  }).finally(() => { unusedOperation = undefined; });
  return unusedOperation;
}

function phase(id: string, value?: 'hibernating' | 'waking', error?: string) {
  usePanelHibernationStore.setState(state => {
    const phases = { ...state.phases }, errors = { ...state.errors };
    if (value) phases[id] = value; else delete phases[id];
    if (error) errors[id] = error; else delete errors[id];
    return { phases, errors };
  });
}

function capturePreview(id: string): PanelPreview {
  const inst = useInstanceStore.getState().instances.get(id)!;
  if (inst.config.panelView === 'terminal') return readTerminalPreview(id) ?? { text: '', terminal: true };
  let lines: string[];
  switch (inst.config.agentProvider) {
    case 'codex': lines = (useCodexStore.getState().sessions[id]?.items ?? []).slice(-100).map(item =>
      item.text ?? item.content?.map(part => part.text ?? '').join('\n') ?? item.command ?? item.aggregatedOutput ?? ''); break;
    case 'opencode': lines = (useOpenCodeStore.getState().sessions[id]?.messages ?? []).slice(-80).map(m =>
      `${m.info.role}\n${m.parts.map(p => p.text ?? p.state?.output ?? '').join('\n')}`); break;
    case 'antigravity': lines = (useAntigravityStore.getState().sessions[id]?.items ?? []).slice(-100).map(item => item.text ?? item.output ?? ''); break;
    default: lines = (useChatStore.getState().sessions.get(id)?.messages ?? []).slice(-80).map(m =>
      `${m.role}\n${'text' in m ? m.text : m.blocks.map(b => b.type === 'text' ? b.text : b.type === 'tool_use' ? b.name : '').join('\n')}`);
  }
  return { text: lines.filter(Boolean).join('\n\n').slice(-60_000), terminal: false };
}

export function hibernatePanel(id: string, automatic = false, minimumIdleMinutes?: number): Promise<void> {
  const pending = operations.get(id);
  if (pending) return pending;
  const task = Promise.resolve().then(async () => {
    const inst = useInstanceStore.getState().instances.get(id);
    if (!inst || isPanelSuspended(id) || !supportsHibernation(inst)) return;
    if (minimumIdleMinutes !== undefined && !isIdleCandidate(id, minimumIdleMinutes)) return;
    const work = panelWorkState(id);
    if (inst.status === 'starting' || inst.config.fork?.openingMessage || work.busy || hasOpenText(id))
      throw new Error('Finish the current turn or draft before hibernating this panel.');
    if (automatic && (!(work.knownIdle || work.terminal) || isPanelViewed(id))) return;
    const revision = panelActivityRevision(id);
    const preview = capturePreview(id);
    if (panelActivityRevision(id) !== revision) return;
    const previewId = inst.hibernation?.previewId ?? crypto.randomUUID();
    phase(id, 'hibernating');
    await invoke('panel_hibernate', { id, previewId, preview });
    // Closing/restoring a workspace during IPC must never resurrect its panel.
    if (!useInstanceStore.getState().instances.has(id)) return;
    usePanelHibernationStore.setState(s => ({ previews: { ...s.previews, [id]: preview } }));
    useInstanceStore.getState().updateInstance(id, { status: 'stopped', hibernation: {
      idleMs: idleTime(id), sleeping: true, previewId,
    } });
    const [{ cleanupPty, markFreshMount }, { clearTerminalState }, { stopOpenCodeWatch }, { stopAntigravityWatch }] = await Promise.all([
      import('../hooks/usePty'), import('../components/terminal/XTermView'), import('./opencodeBridge'), import('./antigravityBridge'),
    ]);
    cleanupPty(id, false);
    clearTerminalState(id);
    markFreshMount(id);
    stopOpenCodeWatch(id); stopAntigravityWatch(id);
    useCodexStore.getState().remove(id);
    useChatStore.getState().destroySession(id);
  }).catch(error => {
    phase(id, undefined, String(error).replace(/^Error: /, ''));
    throw error;
  }).finally(() => {
    const error = usePanelHibernationStore.getState().errors[id];
    phase(id, undefined, error);
    operations.delete(id);
  });
  operations.set(id, task);
  return task;
}

export function wakePanel(id: string): Promise<void> {
  const pending = operations.get(id);
  if (pending) return pending;
  const task = Promise.resolve().then(async () => {
    const inst = useInstanceStore.getState().instances.get(id);
    if (!inst?.hibernation?.sleeping) return;
    phase(id, 'waking');
    await invoke('panel_wake', { id });
    if (!useInstanceStore.getState().instances.has(id)) return;
    const { markFreshMount } = await import('../hooks/usePty');
    markFreshMount(id);
    touchPanel(id);
    useInstanceStore.getState().updateInstance(id, { status: 'starting',
      hibernation: { ...inst.hibernation, idleMs: 0, sleeping: false } });
    usePanelHibernationStore.setState(s => {
      const previews = { ...s.previews }; delete previews[id]; return { previews };
    });
  }).catch(error => {
    phase(id, undefined, String(error).replace(/^Error: /, ''));
    throw error;
  }).finally(() => {
    phase(id, undefined, usePanelHibernationStore.getState().errors[id]); operations.delete(id);
  });
  operations.set(id, task);
  return task;
}
