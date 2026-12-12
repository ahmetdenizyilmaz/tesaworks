import type { ActivityRecord } from '../types/activity';
import { actorKey, byTime, tokenTotal } from './activityGraph';

export const CHAT_INDICES_KEY = 'tessera.activity.chat-indices.v1';
export const MIN_TOKEN_RADIUS = 64;
const TOKEN_SIZE_CAP = 10_000_000_000;
export const MAX_TOKEN_RADIUS = bubbleTokenRadius(TOKEN_SIZE_CAP);
export const TOKEN_BUBBLE_SPACING = 1.5;

export function readChatIndices(value: unknown): Map<string, number> {
  const result = new Map<string, number>(), used = new Set<number>();
  if (!Array.isArray(value)) return result;
  for (const entry of value) {
    if (!Array.isArray(entry) || entry.length !== 2) continue;
    const [key, index] = entry;
    if (typeof key !== 'string' || !Number.isSafeInteger(index) || index < 1 || index > 1_000_000 || result.has(key) || used.has(index)) continue;
    result.set(key, index); used.add(index);
  }
  return result;
}

/** Shuffle new numbers once; existing chat identities never get renumbered. */
export function assignChatIndices(keys: string[], previous: Map<string, number>): Map<string, number> {
  const missing = [...new Set(keys)].filter(key => !previous.has(key));
  if (!missing.length) return previous;
  const used = new Set(previous.values()), numbers: number[] = [];
  for (let next = 1; numbers.length < missing.length; next++) if (!used.has(next)) numbers.push(next);
  for (let i = numbers.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [numbers[i], numbers[j]] = [numbers[j], numbers[i]];
  }
  const result = new Map(previous);
  missing.forEach((key, i) => result.set(key, numbers[i]));
  return result;
}

export interface BubbleUsage { turns: number; tokens: number; missing: number }
/** Total loaded chat usage up to the replay cursor, independent of the link trail/search. */
export function bubbleChatUsage(records: ActivityRecord[], through: ActivityRecord | null = null) {
  const totals = new Map<string, BubbleUsage>();
  for (const record of records) {
    if (record.kind !== 'turn' || (through && byTime(record, through) > 0)) continue;
    const key = actorKey(record.actor), total = totals.get(key) ?? { turns: 0, tokens: 0, missing: 0 };
    const tokens = tokenTotal(record.usage);
    total.turns++;
    if (!record.usage || !Number.isFinite(tokens) || tokens < 0) total.missing++;
    else total.tokens += tokens;
    totals.set(key, total);
  }
  return totals;
}

/** Add about 20 radius units per decade, up to the radius of a 10B-token chat. */
export function bubbleTokenRadius(tokens: number) {
  if (Number.isNaN(tokens) || tokens <= 0) return MIN_TOKEN_RADIUS;
  return MIN_TOKEN_RADIUS + 20 * Math.log10(1 + Math.min(tokens, TOKEN_SIZE_CAP) / 100_000);
}
