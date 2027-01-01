import { useEffect } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { useInstanceStore } from '../store/instanceStore';
import { useChatStore } from '../store/chatStore';
import { useCodexStore } from '../store/codexStore';
import { useOpenCodeStore } from '../store/opencodeStore';
import { useAntigravityStore } from '../store/antigravityStore';
import { useLlmChatStore } from '../store/llmChatStore';
import { useOfficeGameStore } from '../store/officeGameStore';
import { applyPendingOfficeReset } from '../lib/officeReset';
import { useLayoutStore } from '../store/layoutStore';
import { blockedCells, interactionTile, workerDestination } from '../lib/officeSpace';
import { antigravitySignal, claudeSignal, codexSignal, openCodeSignal, recordedSignal, cleanTask, type WorkSignal } from '../lib/officeActivity';
import type { ActivityPage, ActivityRecord } from '../types/activity';
import { recordPanelWorkState } from '../lib/panelWorkState';

/** Stable record IDs make polling, replay, and reopening the office idempotent. */
export function ingestOfficeRecords(records: ActivityRecord[]) {
  useOfficeGameStore.getState().settleUsageBatch(records);
}

let officeViews = 0;
const officeOpened = new Set<() => void>();
/** The office is on screen, and its characters follow at once. */
export function officeShown(): () => void {
  officeViews++;
  for (const update of officeOpened) update();
  return () => { officeViews--; };
}

/** App-wide: characters and rewards keep updating while panels are visible. */
export function useWorkerActivity(): void {
  useEffect(() => {
    let disposed = false, initialized = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let pollTimer: ReturnType<typeof setTimeout> | undefined;
    let lastFullScan = 0;
    let since = useOfficeGameStore.getState().startedAt;
    const latest = new Map<string, ActivityRecord>();
    const latestBySession = new Map<string, ActivityRecord>();
    let pricingReady = false;
    let activityCheckedAt = -Infinity;

    function sync() {
      timer = undefined;
      if (disposed || !initialized) return;
      const panelTypes = useLayoutStore.getState().panelTypes;
      const instances = new Map([...useInstanceStore.getState().instances].filter(([id]) => !['computer', 'widget', 'plugin', 'group', 'remote'].includes(panelTypes[id])));
      useOfficeGameStore.getState().ensureCapacity([...instances.keys()]);
      for (const id of Object.keys(useOfficeGameStore.getState().workers)) {
        if (!instances.has(id)) { useOfficeGameStore.getState().removeWorker(id); }
      }
      const occupied = new Set<string>();
      const blocked = blockedCells(useOfficeGameStore.getState().layout);
      let index = 0;
      for (const [id, instance] of instances) {
        const store = useOfficeGameStore.getState();
        let state: WorkSignal;
        if (instance.config.llmConfig) {
          const conv = useLlmChatStore.getState().conversations[id];
          const question = conv?.messages.filter(m => m.role === 'user').at(-1);
          state = { activity: conv?.error ? 'error' : conv?.isStreaming ? 'responding' : 'idle', task: cleanTask(question?.content ?? ''), detail: conv?.error ?? '' };
        } else if (instance.config.agentProvider === 'codex') {
          state = codexSignal(useCodexStore.getState().sessions[id]);
        } else if (instance.config.agentProvider === 'opencode') {
          const session = useOpenCodeStore.getState().sessions[id];
          state = openCodeSignal(session);
        } else if (instance.config.agentProvider === 'antigravity') {
          // Chat turns are recorded natively in Activity (rewards come from those
          // records, once per turn ID). The native TUI reports nothing structured.
          state = instance.config.panelView !== 'terminal' ? antigravitySignal(useAntigravityStore.getState().sessions[id])
            : { activity: instance.status === 'error' ? 'error' : 'unknown', task: '', detail: instance.status === 'stopped' ? 'Session stopped' : 'The Antigravity terminal reports no structured activity' };
        } else if (instance.config.panelView === 'terminal') {
          const record = instance.claudeSessionId ? latestBySession.get(`claude:${instance.claudeSessionId}`) : latest.get(id);
          state = instance.status === 'stopped' || instance.status === 'error'
            ? { activity: instance.status === 'error' ? 'error' : 'unknown', task: record?.prompt ?? '', detail: 'Session stopped' }
            : recordedSignal(record);
        } else {
          state = claudeSignal(useChatStore.getState().sessions.get(id));
        }
        recordPanelWorkState(id, state.activity, activityCheckedAt);
        if (instance.hibernation?.sleeping) state = { activity: 'idle', task: '', detail: 'Hibernating — wake the panel to resume' };
        let worker = useOfficeGameStore.getState().workers[id];
        if (!worker) {
          store.addWorker(id, workerDestination(store.layout, 'new', index, occupied, blocked));
          worker = useOfficeGameStore.getState().workers[id];
        }
        const desk = store.layout.furniture.find(f=>f.workstationFor===id && f.type==='desk');
        const assigned = desk ? interactionTile(desk) : worker.assignedDesk;
        const keepIdleTarget = state.activity==='idle' && worker.activity==='idle';
        const target = keepIdleTarget ? worker.targetPosition : ['responding','editing_file','writing_file','using_tool'].includes(state.activity) ? assigned : workerDestination(store.layout, state.activity, index, occupied, blocked);
        index++;
        if (worker.assignedDesk.gridX!==assigned.gridX || worker.assignedDesk.gridY!==assigned.gridY) useOfficeGameStore.setState(s=>({workers:{...s.workers,[id]:{...s.workers[id],assignedDesk:assigned}}}));
        occupied.add(`${target.gridX},${target.gridY}`);
        // Avoid writing persistent storage on every streamed token.
        if (worker.activity !== state.activity || worker.task !== state.task || worker.detail !== state.detail || worker.targetPosition.gridX !== target.gridX || worker.targetPosition.gridY !== target.gridY)
          store.updateWorker(id, state.activity, state.task, state.detail, target);
      }
    }
    function schedule() { if (!timer && !disposed && initialized) timer = setTimeout(sync, officeViews ? 60 : 1000); }
    const update = () => { clearTimeout(timer); sync(); };
    officeOpened.add(update);
    async function poll() {
      if (disposed) return;
      try {
        if (!pricingReady) {
          const prices = await invoke<Record<string,import('../types/office').OfficeRates>>('office_prices');
          if (disposed) return;
          useOfficeGameStore.setState({prices:prices ?? {}}); pricingReady=true;
        }
        const store = useOfficeGameStore.getState();
        const full = Date.now() - lastFullScan > 300000;
        const scanSince = full ? store.startedAt : Math.max(store.startedAt, since - 60000);
        const records = new Map<string, ActivityRecord>();
        let before: { at: number; id: string } | null = null;
        const pending = store.pendingRecords;
        // Activity must include an already-running terminal turn, even if it
        // predates the game or its panel got a new ID during workspace restore.
        const liveSessions = [...useInstanceStore.getState().instances.values()]
          .filter(i => !i.config.llmConfig && (i.config.agentProvider ?? 'claude') === 'claude' && i.config.panelView === 'terminal' && i.claudeSessionId)
          .map(i => ({ provider: 'claude', sessionId: i.claudeSessionId! }));
        let refreshOffset = 0;
        do {
          const refreshIds = pending.slice(refreshOffset, refreshOffset + 1000);
          // If the last timeline page was shorter than the pending list,
          // request only the remaining IDs without restarting pagination.
          const refreshOnly = before === null && refreshOffset > 0;
          const page: ActivityPage = await invoke('activity_list', {
            since: refreshOnly ? Number.MAX_SAFE_INTEGER : scanSince, before, limit: 500, refreshIds,
            liveSessions: refreshOffset === 0 ? liveSessions : [], brief: true,
          });
          if (disposed) return;
          if (page.health.error) throw new Error(page.health.error);
          for (const r of page.records) records.set(r.id, r);
          // Native pagination puts the 500 page rows first, then appends
          // refreshed records. A refreshed old turn must not skip a page.
          const last: ActivityRecord | undefined = page.hasMore ? page.records[499] : undefined;
          before = page.hasMore && last ? { at: last.startedAt, id: last.id } : null;
          refreshOffset += 1000;
        } while (!disposed && (before || refreshOffset < pending.length));
        const collected = [...records.values()];
        activityCheckedAt = performance.now();
        ingestOfficeRecords(collected);
        // Every pending ID was refreshed. Drop deleted turns and allow a short
        // grace period for late usage. Full scans still reconcile corrections.
        const waiting = new Set<string>();
        const cutoff = Date.now() - 60_000;
        for (const r of collected) {
          if (r.kind !== 'turn') continue;
          const terminal = ['completed', 'failed', 'interrupted'].includes(r.status);
          if (!terminal || (!r.usage && !r.usageNote && r.updatedAt >= cutoff)) waiting.add(r.id);
          const previous = latest.get(r.actor.id);
          if (!previous || r.startedAt >= previous.startedAt) latest.set(r.actor.id, r);
          const key = `${r.actor.provider}:${r.sessionId}`, previousSession = latestBySession.get(key);
          if (!previousSession || r.startedAt > previousSession.startedAt || (r.startedAt === previousSession.startedAt && r.updatedAt >= previousSession.updatedAt)) latestBySession.set(key, r);
          since = Math.max(since, r.startedAt);
        }
        if (store.syncError || waiting.size !== pending.length || pending.some(id => !waiting.has(id))) {
          useOfficeGameStore.setState({ syncError: null, pendingRecords: [...waiting] });
        }
        if (full) lastFullScan = Date.now();
        sync();
      } catch (error) {
        if (!disposed) useOfficeGameStore.setState({ syncError: `Rewards will catch up when activity reconnects. ${String(error)}` });
      } finally { if (!disposed) pollTimer = setTimeout(poll, 5000); }
    }
    const unsubscribe = [useInstanceStore.subscribe(schedule), useLayoutStore.subscribe((s, old) => { if (s.panelTypes !== old.panelTypes) schedule(); }), useChatStore.subscribe(schedule), useCodexStore.subscribe(schedule), useOpenCodeStore.subscribe(schedule), useAntigravityStore.subscribe(schedule), useLlmChatStore.subscribe(schedule),
      useOfficeGameStore.subscribe((s, old) => { if (s.layout !== old.layout) schedule(); })];
    const activityTimer = setInterval(() => useOfficeGameStore.getState().tickActivity(), 30000);
    void applyPendingOfficeReset().catch(error => {
      if (!disposed) useOfficeGameStore.setState({notice:`Could not apply Office reset: ${String(error)}`});
    }).then(() => {
      if (disposed) return;
      initialized = true; since = useOfficeGameStore.getState().startedAt;
      sync(); void poll();
    });
    return () => { disposed = true; officeOpened.delete(update); clearTimeout(timer); clearTimeout(pollTimer); clearInterval(activityTimer); unsubscribe.forEach(unsub => unsub()); };
  }, []);
}
