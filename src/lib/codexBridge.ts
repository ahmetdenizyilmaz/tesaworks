import { invoke } from "@tauri-apps/api/core";
import { cliStartup } from './cliUpdates';
import { listen } from "@tauri-apps/api/event";
import { isPanelSuspended } from '../store/panelHibernationStore';
import { touchPanel } from './panelActivityClock';
import { useCodexStore } from "../store/codexStore";
import { useInstanceStore } from "../store/instanceStore";
import type { CodexConfig, CodexEvent, CodexSnapshot, CodexThread } from "../types/codex";
import { historyItems } from "./codexReducer";
import type { InstanceConfig } from "../types/instance";

let listener: Promise<unknown> | undefined;
const configuring = new Map<string, Promise<void>>();
const historyReads = new Map<string, Promise<void>>();

/** Fetch the structured transcript only for consumers that actually display or copy it. */
export async function loadDeferredCodexHistory(id: string): Promise<void> {
  const session = useCodexStore.getState().sessions[id];
  if (!session?.historyDeferred || !session.threadId) return;
  const { generation, threadId } = session;
  const pending = historyReads.get(generation);
  if (pending) return pending;
  const executablePath = useInstanceStore.getState().instances.get(id)?.config.codex?.executablePath || null;
  const read = invoke<{ thread: CodexThread }>("codex_read_thread", { threadId, executablePath })
    .then(({ thread }) => {
      if (thread.id !== threadId) throw new Error("Codex returned a different saved conversation");
      useCodexStore.setState(state => {
        const current = state.sessions[id];
        if (current?.generation !== generation || current.threadId !== threadId) return state;
        const merged = new Map(historyItems(thread).map(item => [item.id, item]));
        for (const item of current.items) merged.set(item.id, item);
        return { sessions: { ...state.sessions, [id]: {
          ...current, items: [...merged.values()], historyDeferred: false,
          materialized: current.materialized || !!thread.turns?.length,
        } } };
      });
    })
    .finally(() => historyReads.delete(generation));
  historyReads.set(generation, read);
  return read;
}

function syncThreadSettings(id: string) {
  const store = useInstanceStore.getState();
  const instance = store.instances.get(id);
  const session = useCodexStore.getState().sessions[id];
  const permissions = session?.permissions;
  // Ignore a retiring terminal while an explicit panel change reconnects it.
  if (!session?.connected || instance?.status === "starting" ||
      instance?.config.agentProvider !== "codex") return;
  const current = codexConfig(instance.config);
  // Chat dropdowns are authoritative and may be ahead of the next turn.
  const selection = current.terminal ? session.selection : undefined;
  const model = selection?.model ?? current.model;
  const effort = selection?.effort ?? current.effort;
  const policyChanged = permissions && (current.sandbox !== permissions.sandbox ||
      current.approvalPolicy !== permissions.approvalPolicy ||
      current.approvalsReviewer !== permissions.approvalsReviewer);
  if (!policyChanged && model === current.model && effort === current.effort) return;
  store.updateInstance(id, {
    config: {
      ...instance.config,
      model,
      codex: { ...instance.config.codex, ...permissions, effort },
    },
  });
}

export function initCodexBridge() {
  return (listener ??= listen<CodexEvent>("codex-event", ({ payload }) => {
    if (isPanelSuspended(payload.id)) return;
    // Account/rate-limit polling is not work performed by this panel.
    if (/^(turn|item)\//.test(payload.message.method)) touchPanel(payload.id);
    const instance = useInstanceStore.getState().instances.get(payload.id);
    if (instance?.config.agentProvider !== "codex") return;
    useCodexStore.getState().receive(payload);
    const session = useCodexStore.getState().sessions[payload.id];
    if (payload.message.method === "thread/settings/updated" &&
        session?.generation === payload.generation && session.sequence === payload.sequence &&
        payload.message.params.threadId === session.threadId)
      syncThreadSettings(payload.id);
    if (session?.threadId)
      useInstanceStore
        .getState()
        .updateInstance(payload.id, {
          codexThreadId: session.threadId,
          codexHasTurns: session.materialized,
          codexResumable: session.resumable,
        });
    if (!session?.connected)
      useInstanceStore.getState().setStatus(payload.id, "stopped");
  }));
}
export function codexConfig(config: InstanceConfig): CodexConfig {
  return {
    cwd: config.cwd,
    model: config.model,
    instructions: config.systemPrompt,
    terminal: config.panelView === "terminal",
    effort: config.codex?.effort ?? "",
    sandbox: config.codex?.sandbox ?? "workspace-write",
    approvalPolicy: config.codex?.approvalPolicy ?? "on-request",
    approvalsReviewer: config.codex?.approvalsReviewer ?? "user",
    executablePath: config.codex?.executablePath ?? "",
  };
}
export async function ensureCodex(id: string): Promise<void> {
  const update = cliStartup('codex');
  if (update) await update;
  if (isPanelSuspended(id)) return;
  if (configuring.has(id)) return configuring.get(id);
  const task = (async () => {
    await initCodexBridge();
    const inst = useInstanceStore.getState().instances.get(id);
    if (!inst || inst.config.agentProvider !== "codex")
      throw new Error("Codex panel not found");
    const result = await invoke<CodexSnapshot>("codex_configure", {
      id,
      config: codexConfig(inst.config),
      threadId: inst.codexThreadId ?? null,
    });
    if (!useInstanceStore.getState().instances.has(id) || isPanelSuspended(id)) {
      await invoke("codex_close", { id });
      return;
    }
    useCodexStore.getState().hydrate(id, result);
    useInstanceStore
      .getState()
      .updateInstance(id, {
        codexThreadId: result.threadId,
        codexHasTurns: useCodexStore.getState().sessions[id]?.materialized,
        codexResumable: useCodexStore.getState().sessions[id]?.resumable,
        status: "running",
      });
    // Native changes may be in replay when a previously hidden panel mounts.
    syncThreadSettings(id);
  })();
  configuring.set(id, task);
  try {
    await task;
  } finally {
    configuring.delete(id);
  }
}
