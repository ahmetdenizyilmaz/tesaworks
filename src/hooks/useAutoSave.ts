import { useEffect } from 'react';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { useInstanceStore } from '../store/instanceStore';
import { useLayoutStore } from '../store/layoutStore';
import { getPanelLocations, useGroupStore } from '../store/groupStore';
import { usePluginStore } from '../store/pluginStore';
import { useSettingsStore } from '../store/settingsStore';
import { useSessionStore } from '../store/sessionStore';
import { usePanelShortcutStore } from '../store/panelShortcutStore';
import { useAppearanceStore } from '../store/appearanceStore';
import { usePanelLockStore } from '../store/panelLockStore';
import { useWorkspaceWindowStore } from '../store/workspaceWindowStore';
import { closeWindowViewsForExit } from '../lib/workspaceWindows';
import { flushOffice } from '../lib/officeStorage';
import { panelsRestored } from '../lib/panelBus';
import { cancelScheduledSave, restoreOnce, saveNow, scheduleSave } from '../lib/workspaceSerializer';

const AUTOSAVE_INTERVAL = 30000; // 30 seconds

export function useAutoSave() {
  // Reactive: toggling the setting takes effect without a reload
  const autoSave = useSettingsStore((s) => s.settings.autoSave);

  // Restore on mount (module-level guard in the serializer makes this safe
  // against double-mount / StrictMode / App remount)
  useEffect(() => {
    restoreOnce();
    panelsRestored();
  }, []);

  // Persist active sessions AND the workspace on window close
  useEffect(() => {
    let cancelled = false;
    let unlistenFn: (() => void) | null = null;

    // Registering this listener makes Tauri PREVENT the native close and wait
    // for JS to destroy the window. So the save work must never be able to
    // throw (or the window would stay open forever), and we destroy the
    // window ourselves rather than relying on the default path.
    getCurrentWindow().onCloseRequested(async (event) => {
      event.preventDefault();
      try {
        const instances = useInstanceStore.getState().instances;
        const sessionStore = useSessionStore.getState();
        // Every real panel — the tab strip AND panels inside groups (grouped
        // panels were being missed). Skip orphans, LLM/plugin panels (no
        // resumable session), and anything without a claudeSessionId (an
        // id-less row can't be reopened and was just accumulating junk on
        // every close).
        const real = getPanelLocations();
        instances.forEach((inst) => {
          if (!real.has(inst.id) || inst.config.llmConfig) return;
          if (!inst.claudeSessionId) return;
          sessionStore.addSession({
            instanceId: inst.id,
            name: inst.name,
            projectPath: inst.config.cwd,
            messageCount: 0,
            startedAt: Date.now(),
            endedAt: Date.now(),
            claudeSessionId: inst.claudeSessionId,
            panelView: inst.config.panelView === 'terminal' ? 'terminal' : 'chat',
          });
        });
        saveNow('close');
      } catch (err) {
        console.error('Save on close failed:', err);
      }
      // Must not be swallowed: if destroy() is rejected (e.g. a missing
      // core:window:allow-destroy permission) the close stays prevented and
      // the window becomes impossible to close.
      try {
        await Promise.all([
          closeWindowViewsForExit(),
          Promise.race([flushOffice().catch(console.error), new Promise(resolve => setTimeout(resolve, 1500))]),
        ]);
        await getCurrentWindow().destroy();
      } catch (err) {
        console.error('Window destroy failed — forcing exit:', err);
        const { exit } = await import('@tauri-apps/plugin-process');
        await exit(0);
      }
    }).then((fn) => {
      if (cancelled) {
        fn();
      } else {
        unlistenFn = fn;
      }
    });

    return () => {
      cancelled = true;
      unlistenFn?.();
    };
  }, []);

  // Debounced save on every workspace mutation. With autosave off, this keeps
  // only the copy for a display crash, which is never written to disk.
  useEffect(() => {
    const unsubs = [
      useInstanceStore.subscribe(scheduleSave),
      useLayoutStore.subscribe(scheduleSave),
      useGroupStore.subscribe(scheduleSave),
      usePluginStore.subscribe(scheduleSave),
      usePanelLockStore.subscribe(scheduleSave),
      useAppearanceStore.subscribe(scheduleSave),
      useWorkspaceWindowStore.subscribe(scheduleSave),
      usePanelShortcutStore.subscribe((state, previous) => {
        if (state.bindings !== previous.bindings) scheduleSave();
      }),
    ];

    return () => {
      for (const unsub of unsubs) unsub();
      cancelScheduledSave();
    };
  }, []);

  // Auto-save on interval (safety net), and at once when it is turned on
  useEffect(() => {
    if (autoSave) scheduleSave();
    const timer = setInterval(() => saveNow(), AUTOSAVE_INTERVAL);
    return () => clearInterval(timer);
  }, [autoSave]);
}
