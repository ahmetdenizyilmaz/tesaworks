export const localDate = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

/** What Analytics shows. Without an end it runs until today, also after midnight. */
export interface UsageRange {
  /** A date, a number of days before today, or one of the named ranges. */
  start: string | number | 'month' | 'all';
  end: string | null;
}

export function rangeDates({ start, end }: UsageRange, today: string): { startDate: string; endDate: string } {
  const [year, month, day] = today.split('-').map(Number);
  const startDate = start === 'all' ? '2020-01-01' : start === 'month' ? `${today.slice(0, 8)}01`
    : typeof start === 'number' ? localDate(new Date(year, month - 1, day - start)) : start;
  return { startDate, endDate: end ?? today };
}
