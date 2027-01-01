import { ensureCodex } from '../lib/codexBridge';
import { cliStartup } from '../lib/cliUpdates';
import { ensureOpenCode } from '../lib/opencodeBridge';
import { ensureAntigravity, refreshAntigravity } from '../lib/antigravityBridge';
import { takeTerminalForkPrompt } from '../lib/antigravitySessions';
import { useAntigravityStore } from '../store/antigravityStore';
import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { useInstanceStore } from '../store/instanceStore';
import { buildRoutingEnv } from '../lib/routingEnv';
import { isPanelSuspended } from '../store/panelHibernationStore';
import { rejoinTerminal } from '../lib/rejoin';
import { noteTerminalInput } from '../lib/panelActivityClock';

type PtyState = 'spawning' | 'running' | 'killing';

// Module-level Map prevents double-spawn across re-renders and strict mode double-mount
const spawnedPtys = new Map<string, PtyState>();

// Track exit listener cleanup functions
const exitListeners = new Map<string, () => void>();
const claudeSessionListeners = new Map<string, Promise<UnlistenFn>>();

function stopClaudeSessionTracking(id: string) {
  const pending = claudeSessionListeners.get(id);
  claudeSessionListeners.delete(id);
  void pending?.then(unlisten => unlisten()).catch(() => {});
}

async function trackClaudeSession(id: string) {
  if (claudeSessionListeners.has(id)) return claudeSessionListeners.get(id);
  const pending = listen<{ sessionId: string }>(`pty-claude-session-${id}`, ({ payload }) => {
    if (claudeSessionListeners.get(id) !== pending) return;
    const instance = useInstanceStore.getState().instances.get(id);
    if (instance && (!instance.config.agentProvider || instance.config.agentProvider === 'claude') &&
      instance.claudeSessionId !== payload.sessionId) {
      useInstanceStore.getState().setClaudeSessionId(id, payload.sessionId);
    }
  });
  claudeSessionListeners.set(id, pending);
  try { await pending; }
  catch (error) { stopClaudeSessionTracking(id); throw error; }
}

// Per-instance write chains: Tauri dispatches async commands onto a
// multi-threaded runtime, so independent invokes have no ordering guarantee —
// chaining serializes keystrokes.
const writeChains = new Map<string, Promise<void>>();

function registerExitListener(id: string) {
  // Avoid duplicate listeners
  if (exitListeners.has(id)) return;

  let unlistenFn: (() => void) | null = null;
  let cancelled = false;

  listen<boolean>(`pty-exit-${id}`, ({ payload: stopped }) => {
    // The end of a terminal that was stopped before. The new one is on its way.
    if (stopped && spawnedPtys.get(id) === 'spawning') return;
    stopClaudeSessionTracking(id);
    // PTY died — auto-clean the tracking state
    spawnedPtys.delete(id);
    // Reflect the death in the instance status so the UI stops showing a
    // green "Running" badge (and usage polling stops)
    const inst = useInstanceStore.getState().instances.get(id);
    if (inst && (inst.status === 'running' || inst.status === 'starting')) {
      useInstanceStore.getState().setStatus(id, 'stopped');
    }
    // Clean up this listener
    const cleanup = exitListeners.get(id);
    exitListeners.delete(id);
    if (cleanup) cleanup();
  }).then((fn) => {
    if (cancelled) {
      fn();
    } else {
      unlistenFn = fn;
    }
  });

  exitListeners.set(id, () => {
    cancelled = true;
    unlistenFn?.();
  });
}

export function usePty(instanceId: string) {
  const spawn = async (cols: number, rows: number) => {
    const provider = useInstanceStore.getState().getInstance(instanceId)?.config.agentProvider ?? 'claude';
    const update = provider !== 'opencode' && cliStartup(provider);
    if (update) await update;
    if (isPanelSuspended(instanceId)) return;
    const currentState = spawnedPtys.get(instanceId);
    if (currentState === 'spawning' || currentState === 'running') return;
    // Allow re-spawn if state is 'killing' (React strict mode unmount/remount race)
    spawnedPtys.set(instanceId, 'spawning');

    const instance = useInstanceStore.getState().getInstance(instanceId);
    if (!instance) {
      spawnedPtys.delete(instanceId);
      return;
    }

    // Register one-time exit listener to auto-clean on PTY death
    registerExitListener(instanceId);

    if (instance.config.agentProvider === 'opencode') {
      try {
        await ensureOpenCode(instanceId);
        if (!await rejoinTerminal(instanceId, cols, rows)) await invoke('opencode_terminal_spawn', { id: instanceId, cols, rows });
        spawnedPtys.set(instanceId, 'running');
        useInstanceStore.getState().setStatus(instanceId, 'running');
      } catch (err) {
        spawnedPtys.delete(instanceId);
        useInstanceStore.getState().setStatus(instanceId, 'error');
        throw err;
      }
      return;
    }
    if (instance.config.agentProvider === 'antigravity') {
      try {
        await ensureAntigravity(instanceId);
        // The backend pins (or verifies) the conversation ID, then starts the native TUI on it.
        if (!await rejoinTerminal(instanceId, cols, rows)) await invoke('antigravity_terminal_spawn', { id: instanceId, cols, rows, initialPrompt: takeTerminalForkPrompt(instanceId) });
        spawnedPtys.set(instanceId, 'running');
        useInstanceStore.getState().setStatus(instanceId, 'running');
        await refreshAntigravity(instanceId, true).catch(() => {});
      } catch (err) {
        spawnedPtys.delete(instanceId);
        useInstanceStore.getState().setStatus(instanceId, 'error');
        // A missing conversation is reported by the backend; anything else is shown from here.
        await refreshAntigravity(instanceId, true).catch(() => {});
        if (!useAntigravityStore.getState().sessions[instanceId]?.error) useAntigravityStore.getState().error(instanceId, String(err));
        throw err;
      }
      return;
    }
    if (instance.config.agentProvider === 'codex') {
      try {
        await ensureCodex(instanceId);
        if (!await rejoinTerminal(instanceId, cols, rows)) await invoke('codex_terminal_spawn', { id: instanceId, cols, rows });
        spawnedPtys.set(instanceId, 'running');
        useInstanceStore.getState().setStatus(instanceId, 'running');
      } catch (err) {
        spawnedPtys.delete(instanceId);
        useInstanceStore.getState().setStatus(instanceId, 'error');
        throw err;
      }
      return;
    }

    // Pin the session id before the CLI starts. Rust resumes it if the JSONL
    // exists and passes --session-id otherwise, so this panel owns a known
    // conversation from the first keystroke. Previously the id was left to the
    // CLI and recovered afterwards by picking the newest session in the same
    // directory — which adopted an unrelated conversation whenever two panels
    // shared a folder, or one had been used by Claude Code outside the app.
    let sessionId = instance.claudeSessionId;
    if (!sessionId) {
      sessionId = crypto.randomUUID();
      useInstanceStore.getState().setClaudeSessionId(instanceId, sessionId);
    }

    try {
      // Listen before spawning: SessionStart can arrive before the first PTY byte.
      await trackClaudeSession(instanceId);
      if (await rejoinTerminal(instanceId, cols, rows)) {
        spawnedPtys.set(instanceId, 'running');
        return;
      }
      const env = await buildRoutingEnv(instance.config.routing, instance.config.cwd);
      await invoke('pty_spawn', {
        id: instanceId,
        cwd: instance.config.cwd,
        cols,
        rows,
        model: instance.config.model || null,
        dangerouslySkipPermissions: instance.config.dangerouslySkipPermissions,
        claudeSessionId: sessionId,
        permissionMode: instance.config.permissionMode || null,
        allowedTools: instance.config.allowedTools.length > 0 ? instance.config.allowedTools : null,
        systemPrompt: instance.config.systemPrompt || null,
        claudeTools: instance.config.claudeTools ?? null,
        env,
      });
      spawnedPtys.set(instanceId, 'running');
    } catch (err) {
      console.error(`Failed to spawn PTY for ${instanceId}:`, err);
      stopClaudeSessionTracking(instanceId);
      spawnedPtys.delete(instanceId);
      // Clean up exit listener on spawn failure
      const cleanup = exitListeners.get(instanceId);
      if (cleanup) {
        cleanup();
        exitListeners.delete(instanceId);
      }
      // Propagate so callers can show the failure instead of "Running"
      throw err;
    }
  };

  const write = async (data: string) => {
    if (isPanelSuspended(instanceId)) return;
    noteTerminalInput(instanceId, data);
    const prev = writeChains.get(instanceId) ?? Promise.resolve();
    const next = prev.then(() =>
      invoke<void>('pty_write', { id: instanceId, data }).catch((err) => {
        console.error(`Failed to write to PTY ${instanceId}:`, err);
      }),
    );
    writeChains.set(instanceId, next);
    await next;
  };

  const resize = async (cols: number, rows: number, inputSession?: string) => {
    // The resize coordinator records only successful geometry and reports
    // failures. Swallowing one here would leave xterm and ConPTY out of sync.
    await invoke('pty_resize', { id: instanceId, cols, rows, inputSession });
  };

  const kill = async () => {
    stopClaudeSessionTracking(instanceId);
    spawnedPtys.set(instanceId, 'killing');
    try {
      await invoke('pty_kill', { id: instanceId });
    } catch (err) {
      console.error(`Failed to kill PTY ${instanceId}:`, err);
    }
    spawnedPtys.delete(instanceId);
    // Clean up exit listener
    const cleanup = exitListeners.get(instanceId);
    if (cleanup) {
      cleanup();
      exitListeners.delete(instanceId);
    }
  };

  const onData = (callback: (data: string) => void): Promise<UnlistenFn> => {
    return listen<string>(`pty-data-${instanceId}`, (event) => {
      callback(event.payload);
    });
  };

  return { spawn, write, resize, kill, onData };
}

// Export for external cleanup — also attempts pty_kill as safety net
/**
 * Tear down a panel's Claude process so it can be spawned again.
 *
 * The CLI reads --mcp-config once, at spawn, so a server enabled in McpManager
 * only reaches a terminal that starts afterwards. Restarting is how an open
 * panel picks one up. The conversation survives: the panel keeps its session
 * id and the fresh process resumes it.
 *
 * Callers are responsible for remounting the view afterwards.
 */
export async function restartPty(id: string) {
  stopClaudeSessionTracking(id);
  spawnedPtys.set(id, 'killing');
  try {
    await invoke('pty_kill', { id });
  } catch (err) {
    console.error(`Failed to kill PTY ${id} for restart:`, err);
  }
  spawnedPtys.delete(id);
  const cleanup = exitListeners.get(id);
  if (cleanup) {
    cleanup();
    exitListeners.delete(id);
  }
  // Don't delete the scrollback here: the OLD XTermView unmounts AFTER this
  // returns and re-serializes the dead terminal back into the buffer, which the
  // new mount would then replay — resurrecting exactly the scrollback we wanted
  // gone. Mark the id instead; the next mount clears it after that re-save.
  markFreshMount(id);
}

// Ids whose next XTermView mount should start clean (no scrollback replay).
const freshMountIds: Set<string> =
  ((globalThis as Record<string, unknown>).__freshMountIds as Set<string>) ??
  ((globalThis as Record<string, unknown>).__freshMountIds = new Set<string>());

export function markFreshMount(id: string) {
  freshMountIds.add(id);
}

/** True (once) if this mount should skip restoring saved scrollback. */
export function consumeFreshMount(id: string): boolean {
  return freshMountIds.delete(id);
}

export function cleanupPty(id: string, kill = true) {
  stopClaudeSessionTracking(id);
  spawnedPtys.delete(id);
  writeChains.delete(id);
  // Clean up exit listener
  const cleanup = exitListeners.get(id);
  if (cleanup) {
    cleanup();
    exitListeners.delete(id);
  }
  // Best-effort kill in case PTY is still alive
  if (kill) invoke('pty_kill', { id }).catch(() => {});
}

export function isPtySpawned(id: string): boolean {
  return spawnedPtys.has(id);
}
