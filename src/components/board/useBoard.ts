import { useCallback, useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';

export interface BoardTag {
  id: number;
  name: string;
  description: string;
}
export interface BoardEntry {
  id: number;
  tagId: number;
  sessionKey: string;
  sessionName: string;
  provider: string;
  title: string;
  path: string;
  done: boolean;
  createdAt: number;
}
interface Snapshot {
  tags: BoardTag[];
  entries: BoardEntry[];
}

export function useBoard() {
  const [board, setBoard] = useState<Snapshot | null>(null);
  const [error, setError] = useState('');
  const generation = useRef(0);
  const refresh = useCallback(async () => {
    const request = ++generation.current;
    try {
      const next = await invoke<Snapshot>('board_snapshot');
      if (request === generation.current) {
        setBoard(next);
        setError('');
      }
    } catch (e) {
      if (request === generation.current) setError(String(e));
    }
  }, []);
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
