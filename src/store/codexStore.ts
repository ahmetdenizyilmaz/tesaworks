import { create } from "zustand";
import type { CodexEvent, CodexState, CodexSnapshot } from "../types/codex";
import {
  emptyCodexState,
  historyItems,
  reduceCodex,
} from "../lib/codexReducer";

export const useCodexStore = create<{
  sessions: Record<string, CodexState>;
  events: Record<string, CodexEvent[]>;
  hydrated: Record<string, string>;
  receive: (event: CodexEvent) => void;
  hydrate: (id: string, snapshot: CodexSnapshot) => void;
  remove: (id: string) => void;
  setError: (id: string, error?: string) => void;
}>((set) => ({
  sessions: {},
  events: {},
  hydrated: {},
  receive: (event) =>
    set((state) => {
      const current =
        state.sessions[event.id] ?? emptyCodexState(event.generation);
      // A disconnected generation can be superseded only by an explicit configure/hydrate.
      const next = reduceCodex(current, event);
      const sessions = { ...state.sessions, [event.id]: next };
      // Kept only for a snapshot that is still on its way.
      if (state.hydrated[event.id] === event.generation) return { sessions };
      const events = [...(state.events[event.id] ?? []), event].slice(-4096);
      return { sessions, events: { ...state.events, [event.id]: events } };
    }),
  hydrate: (id, snapshot) =>
    set((state) => {
      const existing = state.sessions[id];
      const queued = (state.events[id] ?? []).filter(
        (e) => e.generation === snapshot.generation,
      );
      const snapshotEvents = [
        ...snapshot.events,
        ...(snapshot.settingsEvent ? [snapshot.settingsEvent] : []),
      ].sort((a, b) => a.sequence - b.sequence);
      const events = [...snapshotEvents, ...queued].sort(
        (a, b) => a.sequence - b.sequence,
      );
      // Group switches remount panels. Keep the accumulated transcript, including
      // output older than the backend replay window, for an already hydrated generation.
      if (existing && state.hydrated[id] === snapshot.generation) {
        let next: CodexState = { ...existing, resumable: existing.resumable || snapshot.resumable };
        for (const event of events) next = reduceCodex(next, event);
        return { sessions: { ...state.sessions, [id]: next } };
      }
      let next: CodexState = {
        ...emptyCodexState(snapshot.generation),
        threadId: snapshot.threadId,
        items: historyItems(snapshot.thread),
        historyDeferred: snapshot.historyDeferred,
        busy: snapshot.busy,
        connected: snapshot.alive,
        materialized: snapshot.materialized ?? !!snapshot.thread.turns?.length,
        resumable: snapshot.resumable ?? snapshot.materialized ?? !!snapshot.thread.turns?.length,
      };
      for (const event of snapshotEvents) next = reduceCodex(next, event);
      // Requests and activity in the snapshot already include its replay events.
      next = {
        ...next,
        requests: snapshot.requests,
        busy: snapshot.busy,
        connected: snapshot.alive,
      };
      for (const event of queued.sort((a, b) => a.sequence - b.sequence))
        next = reduceCodex(next, event);
      if (
        existing?.generation === snapshot.generation &&
        existing.sequence >= next.sequence
      ) {
        // A panel first opened from a collapsed group can already have received
        // more live output than fits in the replay log.
        const items = new Map(next.items.map((item) => [item.id, item]));
        for (const item of existing.items) items.set(item.id, item);
        next.items = [...items.values()];
        // An early ready/status event can predate hydration. Keep an empty
        // thread explicitly false: undefined used to make autosave persist an
        // ID for which Codex had never written a resumable transcript.
        next.materialized = !!(next.materialized || existing.materialized);
        next.resumable = !!(next.resumable || existing.resumable);
        // New backends retain a sequenced settings event independently of
        // replay. Older snapshots may only have the frontend's known policy.
        if (!snapshot.settingsEvent) {
          next.permissions = existing.permissions ?? next.permissions;
          next.selection = existing.selection ?? next.selection;
        }
      }
      return {
        sessions: { ...state.sessions, [id]: next },
        events: { ...state.events, [id]: [] },
        hydrated: { ...state.hydrated, [id]: snapshot.generation },
      };
    }),
  remove: (id) =>
    set((state) => {
      const sessions = { ...state.sessions },
        events = { ...state.events },
        hydrated = { ...state.hydrated };
      delete sessions[id];
      delete events[id];
      delete hydrated[id];
      return { sessions, events, hydrated };
    }),
  setError: (id, error) =>
    set((state) => ({
      sessions: {
        ...state.sessions,
        [id]: { ...(state.sessions[id] ?? emptyCodexState()), error },
      },
    })),
}));
