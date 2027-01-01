import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { create } from 'zustand';

interface Panel { panel: string; name: string; purpose: string }
export interface ComputerControlStatus {
  enabled: boolean;
  /** The user's own copy of the controller; empty for the built-in one. */
  folder: string;
  /** Whether that folder really holds the desktop controller. */
  found: boolean;
  /** Development builds may come without the controller. */
  builtIn: boolean;
  holder: Panel | null;
  request: (Panel & { id: number }) | null;
}

export const useComputerControl = create<{
  status: ComputerControlStatus | null;
  /** Switched on since TesaWorks started, so older panels do not have the tools. */
  turnedOn: boolean;
}>(() => ({ status: null, turnedOn: false }));

/** Follow the native state for as long as the app shell is mounted. */
export function watchComputerControl() {
  let stopped = false;
  let heard = false;
  const unlisten = listen<ComputerControlStatus>('computer-control-changed', event => {
    heard = true;
    if (!stopped) useComputerControl.setState({ status: event.payload });
  });
  // Listen first: an event during the first read is newer than its answer.
  void unlisten.then(() => invoke<ComputerControlStatus>('computer_control_status'))
    .then(status => { if (!stopped && !heard && status) useComputerControl.setState({ status }); })
    .catch(() => {});
  return () => { stopped = true; void unlisten.then(stop => stop()); };
}
