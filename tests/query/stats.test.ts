import { expect, test } from 'vitest';
import { diffOfCounts, diffOfRates, rate } from '../../src/server/query/stats.js';

test('интервал Ньюкомба совпадает с опубликованным примером', () => {
  const d = diffOfRates(56, 70, 48, 80)!;
  expect(d.value).toBeCloseTo(0.2, 4);
  expect(d.low).toBeCloseTo(0.0524, 4);
  expect(d.high).toBeCloseTo(0.3339, 4);
});

test('доля возвращается с числителем и знаменателем, при нуле внизу значения нет', () => {
  expect(rate(1, 5)).toEqual({ value: 0.2, num: 1, den: 5 });
  expect(rate(0, 5)).toEqual({ value: 0, num: 0, den: 5 });
  expect(rate(5, 5)).toEqual({ value: 1, num: 5, den: 5 });
  expect(rate(0, 0)).toEqual({ value: null, num: 0, den: 0 });
});

test('без знаменателя у одной из долей интервала нет', () => {
  expect(diffOfRates(0, 0, 1, 10)).toBeNull();
  expect(diffOfRates(1, 10, 0, 0)).toBeNull();
  expect(diffOfRates(0, 0, 0, 0)).toBeNull();
});

test('на краях 0 из n и n из n интервал не схлопывается', () => {
  // интервал Вильсона для 0 из 10 это 0..0.2775, для 10 из 10 это 0.7225..1
  const none = diffOfRates(0, 10, 0, 10)!;
  expect(none.value).toBe(0);
  expect(none.low).toBeCloseTo(-0.2775, 4);
  expect(none.high).toBeCloseTo(0.2775, 4);
  const all = diffOfRates(10, 10, 0, 10)!;
  expect(all.value).toBe(1);
  expect(all.low).toBeCloseTo(0.6075, 4);
  expect(all.high).toBeCloseTo(1, 10);
});

test('интервал разницы количеств', () => {
  const d = diffOfCounts(120, 100)!;
  expect(d.value).toBe(20);
  expect(d.low).toBeCloseTo(20 - 1.96 * Math.sqrt(220), 10);
  expect(d.high).toBeCloseTo(20 + 1.96 * Math.sqrt(220), 10);
});
