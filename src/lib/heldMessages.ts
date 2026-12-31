import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { create } from 'zustand';

/**
 * Messages from other panels that Rust keeps back while the person has unsent
 * text in a terminal, or a question is open there. Rust decides when each one
 * goes in (`pty/input.rs`); this only mirrors how many are waiting.
 */
export const useHeldMessages = create<{ counts: Record<string, number> }>(() => ({ counts: {} }));

export function heldMessages(id: string): number { return useHeldMessages.getState().counts[id] ?? 0; }

export function setHeldMessages(id: string, count: number) {
  if (heldMessages(id) === count) return;
  useHeldMessages.setState(({ counts }) => {
    const next = { ...counts };
    if (count > 0) next[id] = count; else delete next[id];
    return { counts: next };
  });
}

export function initHeldMessages() {
  const reported = new Set<string>();
  void listen<{ id: string; count: number }>('pty-held', ({ payload }) => {
    reported.add(payload.id);
    setHeldMessages(payload.id, payload.count);
  }).then(() => invoke<Record<string, number>>('pty_held')).then(counts => {
    // After a page reload. An event that arrived meanwhile is newer.
    for (const [id, count] of Object.entries(counts ?? {})) if (!reported.has(id)) setHeldMessages(id, count);
  }).catch(err => console.error('Cannot follow waiting panel messages:', err));
}
