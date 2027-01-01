import { dropQueue } from './claudeChat';
import { useCodexStore } from '../store/codexStore';
import { stopOpenCodeWatch } from './opencodeBridge';
import { stopAntigravityWatch } from './antigravityBridge';
import { useLayoutStore } from '../store/layoutStore';
import { captureGroupSnapshot, removePanelsFromWorkspace, useGroupStore } from '../store/groupStore';
import { usePluginStore } from '../store/pluginStore';
import { useEventBusStore } from '../store/eventBusStore';
import { useLlmChatStore } from '../store/llmChatStore';
import { useChatStore } from '../store/chatStore';
import { useUsageStore } from '../store/usageStore';
import { useInstanceStore } from '../store/instanceStore';
import { cleanupPty } from '../hooks/usePty';
import { destroyTerminal } from '../hooks/useTerminal';
import { clearTerminalState } from '../components/terminal/XTermView';
import { invoke } from '@tauri-apps/api/core';
import { browserCommand } from './browserPanels';
import { closeRemoteGroup, closeRemotePanel, splitRemotePanelId } from '../store/lanStore';
import { captureClosedPanel, recordPanelClose } from './panelHistory';
import { usePanelLockStore } from '../store/panelLockStore';

const closing = new Map<string, Promise<void>>();

/** Drops what a closed agent panel keeps in memory: waiting messages, its
 *  terminal and its chat. Otherwise they stay for the life of the app. */
export function releasePanel(id: string): void {
  dropQueue(id);
  clearTerminalState(id);
  cleanupPty(id, false);
  destroyTerminal(id);
  useChatStore.getState().destroySession(id);
  useUsageStore.getState().clearUsage(id);
}

/**
 * Shared panel close/cleanup logic used by TabBar and TabItem.
 * Handles resource teardown based on panel type, then removes the panel.
 */
export function closePanel(id: string, recordHistory = true): Promise<void> {
  const pending = closing.get(id);
  if (pending) return pending;
  const task = Promise.resolve().then(async () => {
    const saved = recordHistory ? captureClosedPanel(id) : null;
    await closePanelContents(id);
    usePanelLockStore.getState().setLocked(id, false);
    if (saved) recordPanelClose(saved, panelId => closePanel(panelId, false));
  }).finally(() => closing.delete(id));
  closing.set(id, task);
  return task;
}

async function closePanelContents(id: string): Promise<void> {
  // Remote tiles belong only to this viewer; never run local or remote teardown.
  // Check the qualified ID too, in case restore has not populated panelTypes yet.
  if (splitRemotePanelId(id)) {
    closeRemotePanel(id);
    return;
  }
  const group = useGroupStore.getState().groups.get(id);
  if (group?.remotePeerId) {
    closeRemoteGroup(group.remotePeerId);
    return;
  }
  const panelType = useLayoutStore.getState().panelTypes[id];
  if (group || panelType === 'group') {
    // Include live children and saved ancestors before leaving an open subtree.
    const snapshot = captureGroupSnapshot();
    useGroupStore.setState({ groups: snapshot.groups });
    if (group && useGroupStore.getState().groupStack.includes(id)) {
      useGroupStore.getState().jumpToLevel(group.parentId);
    }
    for (const childId of snapshot.groups.get(id)?.childIds ?? []) await closePanel(childId, false);
    removePanelsFromWorkspace([id]);
    return;
  }
  if (useInstanceStore.getState().instances.get(id)?.config.agentProvider === 'opencode') {
    stopOpenCodeWatch(id);
    await invoke('opencode_close', { id }).catch(() => {});
  }
  if (useInstanceStore.getState().instances.get(id)?.config.agentProvider === 'antigravity') {
    stopAntigravityWatch(id);
    await invoke('antigravity_close', { id }).catch(() => {});
  }
  if (useInstanceStore.getState().instances.get(id)?.config.agentProvider === 'codex') {
    await invoke('codex_close', { id }).catch(() => {});
    useCodexStore.getState().remove(id);
  }
  if (panelType === 'widget') {
    // Nothing special for widgets
  } else if (panelType === 'plugin') {
    const plugin = usePluginStore.getState().instances.get(id);
    if (plugin && usePluginStore.getState().registry.get(plugin.pluginName)?.htmlPlugin) {
      // Updating a local package must wait until its native runtime has closed.
      await browserCommand(id, 'browser_panel_close');
    }
    usePluginStore.getState().destroyInstance(id);
    useEventBusStore.getState().cleanupInstance(id);
  } else if (panelType === 'llm') {
    try {
      await invoke('llm_destroy_session', { id });
    } catch {
      // Session may not exist
    }
    useLlmChatStore.getState().removeConversation(id);
  } else {
    // terminal / computer / default
    releasePanel(id);
    try {
      await invoke('pty_kill', { id });
    } catch {
      // PTY may already be dead
    }
    try {
      await invoke('stream_kill', { id });
    } catch {
      // Stream may already be dead
    }
    // Its last words may have started a new one.
    useChatStore.getState().destroySession(id);
  }

  removePanelsFromWorkspace([id]);

  if (panelType !== 'widget' && panelType !== 'plugin') {
    useInstanceStore.getState().removeInstance(id);
  }
}
