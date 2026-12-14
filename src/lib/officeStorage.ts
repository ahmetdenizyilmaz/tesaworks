import { createJSONStorage, type PersistStorage, type StorageValue } from 'zustand/middleware';
import type { OfficeGameState } from '../store/officeGameStore';
import { reportStorageError } from '../store/storageStatus';

type Saved = Partial<OfficeGameState>;
type Snapshot = StorageValue<Saved>;
const name = 'tessera-office';
const nativeStorage = typeof indexedDB !== 'undefined';
let opening: Promise<IDBDatabase> | undefined;
let committed: Snapshot | null = null;
let pending: Snapshot | undefined;
let writing: Promise<void> | undefined;
let readFailed = false;
let writeError: unknown;
let finishLoading: () => void;
export const officeReady = new Promise<void>(resolve => {
  finishLoading = resolve;
  // The fallback is synchronous. Even when all storage is unavailable, the
  // rest of the app can still start.
  if (!nativeStorage) resolve();
});

export function officeHydrated(error?: unknown) {
  if (error) {
    readFailed = true;
    console.error('Office restore failed', error);
    reportStorageError('office', 'Office could not be loaded. Saving Office progress is paused to protect your data.');
  }
  finishLoading();
}

function open() {
  return opening ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('tesaworks-office', 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore('game');
      request.result.createObjectStore('turns');
    };
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error('Office database is busy'));
    request.onsuccess = () => {
      request.result.onversionchange = () => request.result.close();
      resolve(request.result);
    };
  });
}

function complete(tx: IDBTransaction) {
  return new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error('Office transaction aborted'));
  });
}

async function read(): Promise<Snapshot | null> {
  const db = await open();
  const tx = db.transaction(['game', 'turns']);
  const game = tx.objectStore('game').get(name);
  const rows = tx.objectStore('turns').getAll();
  await complete(tx);
  if (!game.result) return null;
  return { ...game.result, state: { ...game.result.state, ledger: Object.fromEntries(rows.result) } };
}

// Commit balances and the corresponding per-turn deduplication records together.
// An idle worker movement or a UI change never serializes the full ledger.
async function write(value: Snapshot) {
  const previous = committed?.state;
  if (previous && committed?.version === value.version &&
      (Object.keys(value.state) as (keyof Saved)[]).every(key => previous[key] === value.state[key])) return;
  const db = await open();
  const tx = db.transaction(['game', 'turns'], 'readwrite');
  const done = complete(tx);
  try {
    const game = tx.objectStore('game');
    const turns = tx.objectStore('turns');
    const { ledger = {}, ...state } = value.state;
    if (committed && state.lastResetId && previous?.lastResetId !== state.lastResetId) {
      game.put(committed, 'before-reset');
    }
    if ((value.version ?? 0) < 3) game.put(value, 'before-tycoon-v3');
    game.put({ state, version: value.version }, name);
    if (previous?.ledger !== ledger) {
      const old = previous?.ledger ?? {};
      for (const key of Object.keys(old)) if (!Object.hasOwn(ledger, key)) turns.delete(key);
      for (const key of Object.keys(ledger)) {
        if (ledger[key] !== old[key]) turns.put([key, ledger[key]], key);
      }
    }
  } catch (error) {
    tx.abort();
    await done.catch(() => {});
    throw error;
  }
  await done;
  committed = value;
}

async function load() {
  await flushOffice();
  committed = await read();
  const legacy = localStorage.getItem(name);
  if (!committed && legacy) {
    const parsed: Snapshot = JSON.parse(legacy);
    if (!parsed?.state || typeof parsed.state !== 'object') throw new Error('Invalid Office data');
    await write(parsed);
  }
  // Keep the legacy copy intact until both stores commit successfully.
  if (committed && legacy && localStorage.getItem(name) === legacy) localStorage.removeItem(name);
  return committed;
}

async function drain() {
  while (pending) {
    const next = pending;
    pending = undefined;
    try {
      await write(next);
      writeError = undefined;
      reportStorageError('office');
    } catch (error) {
      writeError = error;
      console.error('Office save failed', error);
      reportStorageError('office', 'Office progress could not be saved. Check available disk space.');
    }
  }
  writing = undefined;
}

export async function flushOffice() {
  while (writing) await writing;
  if (writeError) throw writeError;
}

export async function readOfficeSnapshot() {
  if (!nativeStorage) return localStorage.getItem(name);
  await officeReady;
  if (readFailed) throw new Error('Office data is unavailable');
  await flushOffice();
  const value = await read();
  return value && JSON.stringify(value);
}

// Non-browser fixtures and environments without IndexedDB retain the original adapter.
export const officeStorage: PersistStorage<Saved> | undefined = !nativeStorage
  ? createJSONStorage<Saved>(() => localStorage)
  : {
    getItem: load,
    setItem: (_, value) => {
      if (readFailed) return;
      pending = value;
      return writing ??= drain();
    },
    async removeItem() {
      await flushOffice();
      const db = await open();
      const tx = db.transaction(['game', 'turns'], 'readwrite');
      tx.objectStore('game').delete(name);
      tx.objectStore('turns').clear();
      await complete(tx);
      committed = null;
    },
  };
