import { expect, it } from 'vitest';
import { rangeDates } from './usageRange';

it('moves to the new day after midnight, except for dates that were picked', () => {
  const week = { start: 6, end: null };
  expect(rangeDates(week, '2026-12-31')).toEqual({ startDate: '2026-12-25', endDate: '2026-12-31' });
  expect(rangeDates(week, '2027-01-01')).toEqual({ startDate: '2026-12-26', endDate: '2027-01-01' });
  expect(rangeDates({ start: 0, end: null }, '2027-01-01')).toEqual({ startDate: '2027-01-01', endDate: '2027-01-01' });
  expect(rangeDates({ start: 'month', end: null }, '2027-01-01').startDate).toBe('2027-01-01');
  expect(rangeDates({ start: '2026-12-01', end: null }, '2027-01-01')).toEqual({ startDate: '2026-12-01', endDate: '2027-01-01' });
  expect(rangeDates({ start: '2026-12-01', end: '2026-12-24' }, '2027-01-01')).toEqual({ startDate: '2026-12-01', endDate: '2026-12-24' });
});
