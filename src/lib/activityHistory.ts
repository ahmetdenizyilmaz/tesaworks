import type { ActivityPage, ActivityRecord } from '../types/activity';
import { byTime } from './activityGraph';

export const ACTIVITY_HISTORY_SIZES = [500, 1000, 2500, 5000, 10000] as const;
export const ACTIVITY_HISTORY_KEY = 'tessera.activity.view.v1';
export const DEFAULT_ACTIVITY_VIEW = {
  historySize: 500, summary: true, filters: true, tokens: true, spotlight: true, replay: true, bubblesOnly: false,
  hidePanelNames: false, sizeByTokens: false,
};
export type ActivityViewSettings = typeof DEFAULT_ACTIVITY_VIEW;
export function activityViewSettings(value: unknown): ActivityViewSettings {
  const v = value && typeof value === 'object' ? value as Partial<ActivityViewSettings> : {};
  const result = { ...DEFAULT_ACTIVITY_VIEW };
  if (ACTIVITY_HISTORY_SIZES.some(size => size === v.historySize)) result.historySize = v.historySize!;
  for (const key of ['summary', 'filters', 'tokens', 'spotlight', 'replay', 'bubblesOnly', 'hidePanelNames', 'sizeByTokens'] as const)
    if (typeof v[key] === 'boolean') result[key] = v[key];
  return result;
}

export interface ActivityPageRequest {
  since: number | null;
  limit: number;
  before?: { at: number; id: string };
}

/** Load a larger replay through the native API's bounded, cursor-based pages. */
export async function loadActivityHistory(
  fetchPage: (request: ActivityPageRequest) => Promise<ActivityPage>,
  since: number | null,
  size: number,
  isCurrent: () => boolean,
): Promise<ActivityPage | null> {
  const limit = activityViewSettings({ historySize: size }).historySize;
  const records = new Map<string, ActivityRecord>();
  let before: ActivityPageRequest['before'];
  let page: ActivityPage;
  do {
    if (!isCurrent()) return null;
    page = await fetchPage({ since, before, limit: Math.min(1000, limit - records.size) });
    if (!isCurrent()) return null;
    const rows = [...page.records].sort(byTime);
    if (!rows.length) return { ...page, records: [...records.values()].sort(byTime), hasMore: false };
    const oldest = rows[0];
    if (before && (oldest.startedAt > before.at || (oldest.startedAt === before.at && oldest.id >= before.id)))
      throw new Error('Activity history did not advance. Refresh to try again.');
    for (const record of rows) records.set(record.id, record);
    before = { at: oldest.startedAt, id: oldest.id };
  } while (page.hasMore && records.size < limit);
  return { ...page, records: [...records.values()].sort(byTime) };
}
