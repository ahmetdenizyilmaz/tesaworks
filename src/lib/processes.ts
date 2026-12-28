import { invoke } from '@tauri-apps/api/core';
import { create } from 'zustand';
import { captureGroupSnapshot } from '../store/groupStore';
import { useInstanceStore } from '../store/instanceStore';
import { useLayoutStore } from '../store/layoutStore';
import { usePluginStore } from '../store/pluginStore';

/** Mirrors ProcessInfo in src-tauri/src/system/processes.rs. */
export interface ProcessInfo {
  pid: number;
  started: number;
  name: string;
  command: string;
  cwd: string;
  memory: number;
  depth: number;
  panelId: string | null;
  kind: 'agent' | 'tool' | 'server' | 'process';
  ports: { port: number; address: string }[];
  connections: number;
  tunnel: boolean;
  detached: boolean;
  knownOrigin: boolean;
}

/** A server just started for a test or a page load is not "unused" yet. */
export const IDLE_SERVER_MINUTES = 10;

interface ProcessState {
  open: boolean;
  list: ProcessInfo[];
  loaded: boolean;
  error: string | null;
  setOpen: (open: boolean) => void;
  refresh: () => Promise<void>;
}

let pending: Promise<void> | null = null;

export const useProcessStore = create<ProcessState>(set => ({
  open: false, list: [], loaded: false, error: null,
  setOpen: open => set({ open }),
  // One scan at a time; a slow machine must not queue them up.
  refresh: () => pending ??= invoke<ProcessInfo[] | null>('processes_list')
    .then(list => set({ list: list ?? [], loaded: true, error: null }), error => set({ loaded: true, error: String(error) }))
    .finally(() => { pending = null; }),
}));

export const processKey = (p: Pick<ProcessInfo, 'pid' | 'started'>) => `${p.pid}:${p.started}`;

/** Ask Windows again afterwards so the list never shows a guess. */
export async function stopProcesses(targets: ProcessInfo[]): Promise<string[]> {
  const results = await Promise.allSettled(targets.map(p => invoke<boolean>('process_stop', { pid: p.pid, started: p.started })));
  await pending;
  await useProcessStore.getState().refresh();
  return results.flatMap((r, i) => r.status === 'rejected' ? [`${processTitle(targets[i])}: ${String(r.reason)}`] : []);
}

export function serverUrl(p: ProcessInfo): string | null {
  const listener = p.ports[0];
  if (!listener || p.tunnel) return null;
  const { address, port } = listener;
  // Wildcard and IPv4 loopback servers answer on 127.0.0.1.
  const host = address === '0.0.0.0' || address === '::' || address.startsWith('127.') ? '127.0.0.1'
    : address.includes(':') ? `[${address}]` : address;
  return `http://${host}:${port}/`;
}

export function idleServers(list: ProcessInfo[], now = Date.now()): ProcessInfo[] {
  return list.filter(p => p.kind === 'server' && !p.tunnel && p.knownOrigin && p.connections === 0
    && now / 1000 - p.started >= IDLE_SERVER_MINUTES * 60);
}

const GENERIC_FOLDERS = /^(_?build|dist|out|public|www|src|server|site)$/i;

/** The project folder says more than "python.exe". */
export function processTitle(p: ProcessInfo): string {
  if (p.kind !== 'server' || p.tunnel) return p.name.replace(/\.exe$/i, '');
  const parts = p.cwd.split(/[\\/]/).filter(Boolean);
  while (parts.length > 2 && GENERIC_FOLDERS.test(parts[parts.length - 1])) parts.pop();
  // "f" alone says nothing; "concepts/f" does.
  const last = parts[parts.length - 1], above = parts[parts.length - 2];
  const folder = last?.length <= 2 && above && !above.endsWith(':') ? `${above}/${last}` : last;
  return folder && !folder.endsWith(':') ? folder : p.name.replace(/\.exe$/i, '');
}

export function formatAge(started: number, now = Date.now()): string {
  const minutes = Math.max(0, Math.floor((now / 1000 - started) / 60));
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  return hours < 48 ? `${hours} h` : `${Math.floor(hours / 24)} days`;
}

export function formatMemory(bytes: number): string {
  const mb = bytes / 1024 / 1024;
  return mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${Math.max(1, Math.round(mb))} MB`;
}

/** Null once the panel has been closed. */
export function openPanelName(id: string | null): string | null {
  if (!id) return null;
  const widget = useLayoutStore.getState().widgetKinds[id];
  return captureGroupSnapshot().groups.get(id)?.name ?? useInstanceStore.getState().instances.get(id)?.name
    ?? usePluginStore.getState().instances.get(id)?.title ?? widget ?? null;
}

export interface ProcessGroup {
  id: string;
  name: string;
  panelId: string | null;
  items: ProcessInfo[];
  memory: number;
}

/** Open panels in list order, then shared TesaWorks services, then leftovers. */
export function groupProcesses(list: ProcessInfo[], nameOf: (id: string | null) => string | null = openPanelName): ProcessGroup[] {
  const groups = new Map<string, ProcessGroup>();
  for (const p of list) {
    const name = nameOf(p.panelId);
    const shared = !name && !p.detached;
    const id = name ? p.panelId! : shared ? ' shared' : ' none';
    const group = groups.get(id) ?? { id, name: name ?? (shared ? 'TesaWorks' : 'No panel'), panelId: name ? p.panelId : null, items: [], memory: 0 };
    group.items.push(p); group.memory += p.memory;
    groups.set(id, group);
  }
  const rank = (g: ProcessGroup) => g.id === ' none' ? 2 : g.id === ' shared' ? 1 : 0;
  return [...groups.values()].sort((a, b) => rank(a) - rank(b));
}
