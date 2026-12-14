import { invoke } from "@tauri-apps/api/core";
import { useInstanceStore } from "../store/instanceStore";
import {
  useLayoutStore,
  canAddPanel,
  notifyPanelLimit,
} from "../store/layoutStore";
import { getPanelLocations } from "../store/groupStore";
import { useSettingsStore } from "../store/settingsStore";
import { useCodexStore } from "../store/codexStore";
import { ensureCodex } from "./codexBridge";
import { cleanupPty } from "../hooks/usePty";
import { clearTerminalState } from "../components/terminal/XTermView";
import type { CodexConfig } from "../types/codex";
import { applyForkToInstance } from "./forkActions";
import { panelDestination, placePanel } from './panelPlacement';
import { focusShortcutPanel } from './panelShortcuts';
import { removePanelsFromWorkspace } from '../store/groupStore';

export function findCodexPanel(threadId: string): string | undefined {
  const live = getPanelLocations();
  return [...useInstanceStore.getState().instances.values()].find(
    (i) =>
      live.has(i.id) &&
      i.config.agentProvider === "codex" &&
      i.codexThreadId === threadId,
  )?.id;
}
export function focusCodexPanel(id: string): void {
  focusShortcutPanel(id);
}
export async function openCodexSession(
  config: CodexConfig,
  threadId?: string,
  wizardId?: string,
): Promise<string> {
  const destination = panelDestination(wizardId);
  if (threadId) {
    const existing = findCodexPanel(threadId);
    if (existing) {
      if (wizardId) removePanelsFromWorkspace([wizardId]);
      focusCodexPanel(existing);
      return existing;
    }
  }
  if (!wizardId && !canAddPanel()) {
    notifyPanelLimit();
    throw new Error("Panel limit reached");
  }
  const store = useInstanceStore.getState();
  const id = store.addInstance(
    {
      agentProvider: "codex",
      cwd: config.cwd,
      model: config.model,
      panelView: config.terminal ? "terminal" : "chat",
      codex: {
        effort: config.effort,
        sandbox: config.sandbox,
        approvalPolicy: config.approvalPolicy,
        approvalsReviewer: config.approvalsReviewer ?? "user",
        executablePath: config.executablePath,
      },
      systemPrompt: config.instructions,
      dangerouslySkipPermissions: false,
      permissionMode: "default",
      allowedTools: [],
      maxBudget: 0,
      agentMode: false,
    },
    "Codex · " + (config.cwd.split(/[\\/]/).filter(Boolean).pop() ?? "Session"),
  );
  if (threadId) store.updateInstance(id, { codexThreadId: threadId });
  await applyForkToInstance(id);
  try {
    await ensureCodex(id);
    if (wizardId && !useLayoutStore.getState().panelTypes[wizardId]) {
      throw new Error("Panel creation was cancelled.");
    }
    if (!wizardId && !canAddPanel()) throw new Error("Panel limit reached");
  } catch (e) {
    store.removeInstance(id);
    useCodexStore.getState().remove(id);
    await invoke("codex_close", { id }).catch(() => {});
    throw e;
  }
  placePanel(id, 'terminal', destination, wizardId);
  useSettingsStore.getState().updateSettings({
    lastSessionPreset: {
      kind: "codex",
      model: config.model,
      cwd: config.cwd,
      panelView: config.terminal ? "terminal" : "chat",
      codex: config,
    },
  });
  return id;
}
export async function restartCodex(
  id: string,
  fresh = false,
  threadId?: string,
  cwd?: string,
): Promise<void> {
  useInstanceStore.getState().setStatus(id, "starting");
  await invoke("pty_kill", { id }).catch(() => {});
  cleanupPty(id, false);
  clearTerminalState(id);
  await invoke("codex_close", { id });
  useCodexStore.getState().remove(id);
  const inst = useInstanceStore.getState().instances.get(id);
  if (!inst) return;
  useInstanceStore.getState().updateInstance(id, {
    status: "starting",
    codexThreadId: fresh
      ? undefined
      : (threadId ??
        (inst.codexHasTurns === false && !inst.codexResumable ? undefined : inst.codexThreadId)),
    codexHasTurns: !!threadId || (!fresh && inst.codexHasTurns),
    codexResumable: !fresh && (!!threadId || inst.codexResumable),
    config: cwd ? { ...inst.config, cwd } : inst.config,
  });
  await ensureCodex(id);
}
