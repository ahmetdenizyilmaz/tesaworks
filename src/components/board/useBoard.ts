import { useCallback, useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';

export const OPEN_UNREAD = 'tesaworks:open-unread-board-entry';

export interface BoardTag {
  id: number;
  name: string;
  description: string;
}
export interface BoardEntry {
  id: number;
  unread: boolean;
  tagId: number;
  sessionKey: string;
  panelId: string;
  sessionName: string;
  provider: string;
  title: string;
  path: string;
  done: boolean;
  createdAt: number;
}
export interface BoardStatus {
  enabled: boolean;
  unread: number;
}
interface Snapshot {
  enabled: boolean;
  tags: BoardTag[];
  entries: BoardEntry[];
}

export function useBoard() {
  return useBoardData<Snapshot>('board_snapshot');
}

// Keep only a count and the switch in the main window. Paths, titles and
// session names are loaded only when viewing the board or its settings.
export function useBoardStatus() {
  return useBoardData<BoardStatus>('board_status').board;
}

function useBoardData<T extends Snapshot | BoardStatus>(command: 'board_snapshot' | 'board_status') {
  const [board, setBoard] = useState<T | null>(null);
  const [error, setError] = useState('');
  const generation = useRef(0);
  const refresh = useCallback(async () => {
    const request = ++generation.current;
    try {
      const next = await invoke<T>(command);
      if (request === generation.current) {
        // A window focus event often returns the same badge count. Avoid
        // re-rendering the main workspace on every such refresh.
        setBoard(previous => previous && 'unread' in previous && 'unread' in next
          && previous.enabled === next.enabled && previous.unread === next.unread ? previous : next);
        setError('');
      }
    } catch (e) {
      if (request === generation.current) setError(String(e));
    }
  }, [command]);
  useEffect(() => {
    let disposed = false;
    const subscribed = listen('llm-board-changed', () => {
      if (!disposed) void refresh();
    });
    void subscribed.then(
      () => {
        if (!disposed) void refresh();
      },
      () => {
        if (!disposed) void refresh();
      },
    );
    window.addEventListener('focus', refresh);
    return () => {
      disposed = true;
      generation.current++;
      void subscribed.then(
        (off) => off(),
        () => {},
      );
      window.removeEventListener('focus', refresh);
    };
  }, [refresh]);
  return { board, error, refresh };
}
