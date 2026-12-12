import { describe, expect, it, vi } from 'vitest';
import type { ActivityRecord } from '../types/activity';
import { assignChatIndices, readChatIndices, bubbleChatUsage, bubbleTokenRadius, MIN_TOKEN_RADIUS, MAX_TOKEN_RADIUS, TOKEN_BUBBLE_SPACING } from './activityBubbleAppearance';
import { activityViewSettings, DEFAULT_ACTIVITY_VIEW } from './activityHistory';
import { bubblePosition } from './activityReplay';

const turn = (id: string, tokens: number | null, at: number): ActivityRecord => ({
  id, kind: 'turn', actor: { id: 'a', provider: 'codex', name: 'Private name', device: null, model: null },
  target: null, sessionId: 's', startedAt: at, updatedAt: at, status: 'completed', origin: 'user',
  prompt: '', response: '', parentId: null, usageNote: null,
  usage: tokens === null ? null : { input: tokens, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 50 },
});

describe('bubble appearance', () => {
  it('assigns shuffled unique numbers and preserves them across filters, reloads, and added chats', () => {
    const random = vi.spyOn(Math, 'random').mockReturnValue(0);
    try {
      const keys = ['claude:a', 'codex:a', 'claude:b'];
      const indices = assignChatIndices(keys, new Map());
      expect([...indices.values()].sort()).toEqual([1, 2, 3]);
      expect([...indices.values()]).not.toEqual([1, 2, 3]);
      expect(assignChatIndices([keys[1]], indices)).toBe(indices);
      const restored = readChatIndices(JSON.parse(JSON.stringify([...indices])));
      const added = assignChatIndices([...keys, 'codex:new', keys[0]], restored);
      for (const key of keys) expect(added.get(key)).toBe(indices.get(key));
      expect(new Set(added.values()).size).toBe(4);
    } finally { random.mockRestore(); }
  });
  it('repairs malformed or duplicate saved numbers without collapsing identities', () => {
    const restored = readChatIndices([['a', 1], ['b', 1], ['a', 9], ['c', -2], ['d', Infinity], ['e', '3'], null]);
    expect([...restored]).toEqual([['a', 1]]);
    expect(readChatIndices({ a: 1 }).size).toBe(0);
    const assigned = assignChatIndices(['a', 'b', 'c'], restored);
    expect(assigned.get('a')).toBe(1);
    expect(new Set(assigned.values()).size).toBe(3);
  });
  it('counts total chat usage through replay time, excluding handoffs, future turns and reasoning duplication', () => {
    const first = turn('a', 100, 0), missing = turn('b', null, 90_000), current = turn('c', 1000, 90_000);
    const handoff = { ...turn('handoff', 9000, 1), kind: 'handoff' as const };
    const future = turn('z', 10_000, 90_000);
    const records = [first, handoff, missing, current, future];
    expect(bubbleChatUsage(records, current).get('codex:a')).toEqual({ turns: 3, tokens: 1100, missing: 1 });
    expect(bubbleChatUsage(records).get('codex:a')).toEqual({ turns: 4, tokens: 11100, missing: 1 });
    expect(bubbleChatUsage([turn('zero', 0, 0)]).get('codex:a')).toEqual({ turns: 1, tokens: 0, missing: 0 });
  });
  it('compresses huge usage differences logarithmically with readable, finite bounds', () => {
    const radii = [0, 100, 1000, 10000, 1e6, 1e9, 1e15].map(bubbleTokenRadius);
    expect(radii[0]).toBe(MIN_TOKEN_RADIUS);
    expect(radii.at(-1)).toBe(MAX_TOKEN_RADIUS);
    expect(radii.every((radius, i) => radius >= MIN_TOKEN_RADIUS && radius <= MAX_TOKEN_RADIUS && (!i || radius >= radii[i - 1]))).toBe(true);
    expect(bubbleTokenRadius(100_000)).toBeCloseTo(MIN_TOKEN_RADIUS + 20 * Math.log10(2));
    expect(bubbleTokenRadius(1e9)).toBeCloseTo(144, 2);
    expect(bubbleTokenRadius(3e9)).toBeCloseTo(153.54, 2);
    expect(bubbleTokenRadius(1e10 - 1)).toBeLessThan(MAX_TOKEN_RADIUS);
    expect(bubbleTokenRadius(1e10)).toBe(MAX_TOKEN_RADIUS);
    expect(MAX_TOKEN_RADIUS).toBeCloseTo(164, 2);
    expect(bubbleTokenRadius(NaN)).toBe(MIN_TOKEN_RADIUS);
    expect(bubbleTokenRadius(-100)).toBe(MIN_TOKEN_RADIUS);
    expect(bubbleTokenRadius(Infinity)).toBe(MAX_TOKEN_RADIUS);
    // Leave room for a turn label 28 units below one disc and the next disc's halo.
    const points = Array.from({ length: 100 }, (_, i) => bubblePosition(i));
    for (let i = 0; i < points.length; i++) for (let j = 0; j < i; j++)
      expect(Math.hypot(points[i].x - points[j].x, points[i].y - points[j].y) * TOKEN_BUBBLE_SPACING).toBeGreaterThan(2 * MAX_TOKEN_RADIUS + 28 + 10);
  });
  it('keeps old preferences compatible and validates the two independent options', () => {
    expect(activityViewSettings({ hidePanelNames: 'yes', sizeByTokens: 1 })).toEqual(DEFAULT_ACTIVITY_VIEW);
    expect(activityViewSettings({ hidePanelNames: true, sizeByTokens: true })).toMatchObject({ hidePanelNames: true, sizeByTokens: true });
    expect(activityViewSettings({ historySize: 10000, tokens: false })).toMatchObject({ hidePanelNames: false, sizeByTokens: false, historySize: 10000 });
  });
});
