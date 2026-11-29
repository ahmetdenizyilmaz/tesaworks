import { describe, expect, it } from 'vitest';
import type { ActivityRecord } from '../types/activity';
import { activityViewSettings, DEFAULT_ACTIVITY_VIEW, loadActivityHistory, type ActivityPageRequest } from './activityHistory';
import { bubbleFrame, DEFAULT_REPLAY, replaySchedule } from './activityReplay';

const record = (index: number): ActivityRecord => ({
  id: String(index).padStart(5, '0'), startedAt: Math.floor(index / 3), updatedAt: index,
  actor: { id: 'a', name: 'Chat', provider: 'codex', model: null, device: null },
  kind: 'turn', origin: 'user', status: 'completed', sessionId: 's', target: null,
  parentId: null, prompt: '', response: '', usageNote: null,
  usage: { input: 10, output: 20, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
});
const health = { error: null, lastScan: 1 };
describe('large activity history', () => {
  it('loads 10,000 events through bounded pages, keeping equal-timestamp boundaries and totals', async () => {
    const all = Array.from({ length: 10003 }, (_, i) => record(i)).reverse();
    const calls: ActivityPageRequest[] = [];
    const page = await loadActivityHistory(async args => {
      calls.push(args);
      const matching = all.filter(r => !args.before || r.startedAt < args.before.at || (r.startedAt === args.before.at && r.id < args.before.id));
      return { records: matching.slice(0, args.limit), hasMore: matching.length > args.limit, health };
    }, null, 10000, () => true);
    expect(calls).toHaveLength(10);
    expect(calls.every(c => c.limit <= 1000)).toBe(true);
    expect(page?.records).toHaveLength(10000);
    expect(new Set(page?.records.map(r => r.id)).size).toBe(10000);
    expect(page?.records[0].id).toBe('00003');
    expect(page?.records.at(-1)?.id).toBe('10002');
    expect(page?.hasMore).toBe(true);
    const frame = bubbleFrame(page!.records, 9999, 0, 10000);
    expect(frame.visible).toHaveLength(10000);
    expect(frame.links[0].count).toBe(10000);
    expect(frame.totals.get('codex:a')).toMatchObject({ turns: 10000, tokens: 300000 });
    expect(replaySchedule(page!.records, DEFAULT_REPLAY).ids).toHaveLength(10000);
    expect(bubbleFrame(page!.records, 9999, 0, 500).visible).toHaveLength(500);
    expect(bubbleFrame(page!.records, 9999, 60, 10000).visible.length).toBeLessThan(200);
  });
  it('abandons stale range requests before loading any more pages', async () => {
    let current = true, calls = 0;
    const result = await loadActivityHistory(async () => {
      calls++; current = false;
      return { records: [record(0)], hasMore: true, health };
    }, null, 10000, () => current);
    expect(result).toBeNull();
    expect(calls).toBe(1);
  });
  it('stops at exhausted history and rejects a repeating cursor', async () => {
    const result = await loadActivityHistory(async () => ({ records: [record(0)], hasMore: false, health }), null, 10000, () => true);
    expect(result?.records).toHaveLength(1);
    expect(result?.hasMore).toBe(false);
    await expect(loadActivityHistory(async () => ({ records: [record(0)], hasMore: true, health }), null, 10000, () => true))
      .rejects.toThrow('did not advance');
  });
  it('sanitizes saved history and visibility preferences', () => {
    expect(activityViewSettings(null)).toEqual(DEFAULT_ACTIVITY_VIEW);
    expect(activityViewSettings({ historySize: Infinity, tokens: 'false' })).toEqual(DEFAULT_ACTIVITY_VIEW);
    expect(activityViewSettings({ historySize: 10000, summary: false, tokens: false, bubblesOnly: true })).toMatchObject({
      historySize: 10000, summary: false, tokens: false, bubblesOnly: true, filters: true,
    });
  });
});
