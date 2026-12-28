import { expect, it } from 'vitest';
import { tabDropIndex, tabPlace } from './tabDrop';

it('uses the edges of a folder tab for its position and only the middle for filing', () => {
  const tab = { left: 100, width: 100 };
  expect([105, 125, 135, 150, 165, 175, 195].map(x => tabPlace(x, tab, true)))
    .toEqual(['before', 'before', 'into', 'into', 'into', 'after', 'after']);
  expect([105, 149, 151, 195].map(x => tabPlace(x, tab, false))).toEqual(['before', 'before', 'after', 'after']);
});

it('drops a tab exactly beside its target from either direction', () => {
  const order = ['a', 'b', 'c', 'd'];
  const drop = (id: string, target: string, place: 'before' | 'after') => {
    const next = order.filter(x => x !== id);
    next.splice(tabDropIndex(order, id, target, place), 0, id);
    return next.join('');
  };
  expect(drop('a', 'c', 'before')).toBe('bacd');
  expect(drop('a', 'c', 'after')).toBe('bcad');
  expect(drop('d', 'b', 'before')).toBe('adbc');
  expect(drop('d', 'b', 'after')).toBe('abdc');
  expect(drop('b', 'd', 'after')).toBe('acdb');
  expect(tabDropIndex(order, 'a', 'gone', 'after')).toBe(-1);
});
