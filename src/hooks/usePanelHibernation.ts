import { useEffect } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { useInstanceStore } from '../store/instanceStore';
import { useSettingsStore } from '../store/settingsStore';
import { usePanelHibernationStore, isPanelSuspended } from '../store/panelHibernationStore';
import { elapsedAppTime, HIBERNATION_TICK_MS } from '../lib/panelHibernationPolicy';
import { forgetPanelActivity, idleTime, isPanelViewed, panelActivityRevision, setIdleTime } from '../lib/panelActivityClock';
import { forgetPanelWorkState, panelWorkState } from '../lib/panelWorkState';
import { canEverSleep, hasOpenText, hibernatePanel, idlePanelIds, keepingAwake } from '../lib/panelHibernation';

/** A panel that had to stay awake is asked about again after this time, or once it was used. */
const ASK_AGAIN_MS = 5 * 60_000;

export function usePanelHibernation() {
  useEffect(() => {
    let previous = performance.now();
    const seen = new Map<string, number>();
    const refused = new Map<string, { at: number; revision: number }>();
    let asking = false;
    const tick = () => {
      const now = performance.now(), elapsed = elapsedAppTime(previous, now);
      previous = now;
      for (const [id, inst] of useInstanceStore.getState().instances) {
        if (!canEverSleep(id)) continue;
        const revision = panelActivityRevision(id);
        const touched = revision !== (seen.get(id) ?? 0);
        seen.set(id, revision);
        if (isPanelSuspended(id)) continue;
        const used = touched || isPanelViewed(id) || panelWorkState(id).busy || hasOpenText(id) || inst.status === 'starting';
        setIdleTime(id, used ? 0 : idleTime(id) + elapsed);
      }
      const minutes = useSettingsStore.getState().settings.panelHibernationMinutes;
      if (asking || !(minutes > 0)) return;
      const quiet = idlePanelIds(minutes).filter(id => {
        const last = refused.get(id);
        return !last || now - last.at >= ASK_AGAIN_MS || last.revision !== panelActivityRevision(id);
      });
      if (!quiet.length) return;
      asking = true;
      void (async () => {
        const refuse = (id: string) => refused.set(id, { at: performance.now(), revision: panelActivityRevision(id) });
        // Without an answer nothing sleeps: a server of the panel would end with it.
        const awake = await keepingAwake(quiet, minutes).catch(() => null);
        for (const id of quiet) {
          if (!awake || awake[id]) refuse(id);
          // A busy race or disk error must not hammer the native service.
          else await hibernatePanel(id, true, minutes).catch(() => refuse(id));
        }
      })().finally(() => { asking = false; });
    };
    const timer = setInterval(tick, HIBERNATION_TICK_MS);
    const unsubscribe = useInstanceStore.subscribe((state, old) => {
      const restored = [...state.instances.values()].filter(inst => inst.hibernation?.sleeping && !old.instances.has(inst.id)).map(inst => inst.id);
      if (restored.length) void invoke('panel_hibernation_restore', { ids: restored }).catch(() => {});
      for (const id of old.instances.keys()) {
        if (state.instances.has(id)) continue;
        seen.delete(id); refused.delete(id); forgetPanelActivity(id); forgetPanelWorkState(id);
        // Also forget native guards; this command cannot start a process.
        void invoke('panel_wake', { id }).catch(() => {});
        usePanelHibernationStore.setState(s => {
          const previews = { ...s.previews }, phases = { ...s.phases }, errors = { ...s.errors };
          delete previews[id]; delete phases[id]; delete errors[id]; return { previews, phases, errors };
        });
      }
    });
    return () => { clearInterval(timer); unsubscribe(); };
  }, []);
}
