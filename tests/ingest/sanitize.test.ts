import { describe, expect, test } from 'vitest';
import { cleanPath, cleanReferrer, cleanText, findPii } from '../../src/server/ingest/sanitize.js';

test.each([
  ['/reset-password?token=abc#x', '/reset-password'],
  ['/u/ivan@mail.ru/edit', '/u/:id/edit'],
  ['/v/3f9a1c5e7b2d4f6081a3c5e7f9b1d3f5', '/v/:id'],
  ['/lesson/linear-algebra-vectors-and-matrices-01', '/lesson/linear-algebra-vectors-and-matrices-01'],
  ['/u/ivan%40mail.ru', '/u/:id'],
  ['/confirm/Ab3dEf6hIj9kLm2nOp5qRs8tUv1wXy4z', '/confirm/:id'],
  // 31 знак ещё не считается случайной строкой
  ['/v/3f9a1c5e7b2d4f6081a3c5e7f9b1d3f', '/v/3f9a1c5e7b2d4f6081a3c5e7f9b1d3f'],
  ['https://user:pass@krugozor.tech/today?x=1', '/today'],
  ['/bad%E0%A4%A', '/bad%E0%A4%A'],
  ['/#/reset?token=abc', '/'],
])('cleanPath %s', (raw, out) => expect(cleanPath(raw)).toBe(out));

test.each([
  ['ivan@mail.ru', 'email'],
  ['пишите на Ivan.P+x@почта.рф, жду', 'email'],
  ['https://a.ru/?email=ivan%40mail.ru', 'email'],
  ['+7 (916) 123-45-67', 'phone'],
  ['89161234567', 'phone'],
  ['2026-12-24', null],
  ['урок 12', null],
  ['@krugozor', null],
  ['1234567890', null],
])('findPii %s', (v, out) => expect(findPii(v)).toBe(out));

test('findPii не зависает на длинной строке', () => {
  const started = Date.now();
  expect(findPii(`${'a'.repeat(32_000)}@`)).toBe(null);
  expect(findPii('a@'.repeat(16_000))).toBe(null);
  expect(findPii(`a@${'a.'.repeat(16_000)}1`)).toBe(null);
  expect(Date.now() - started).toBeLessThan(1000);
});

describe('cleanReferrer', () => {
  test('оставляет домен и путь', () => {
    expect(cleanReferrer('https://user:pw@Forum.Example.com:8080/t/42?sid=S#p')).toEqual({
      host: 'forum.example.com',
      path: '/t/42',
    });
  });

  test('убирает из пути почту и телефон', () => {
    expect(cleanReferrer('https://wa.me/79161234567')).toEqual({ host: 'wa.me', path: '/:id' });
    expect(cleanReferrer('https://a.ru/u/ivan@mail.ru')).toEqual({ host: 'a.ru', path: '/u/:id' });
  });

  test.each(['', 'не адрес', 'javascript:alert(1)', 'android-app://org.telegram.messenger'])(
    'не адрес сайта: %s',
    (raw) => expect(cleanReferrer(raw)).toBe(null),
  );
});

test('cleanText убирает то, что не принимает база, и обрезает', () => {
  expect(cleanText('a\u0000b\ud800c😀')).toBe('ab\ufffdc😀');
  // пара не должна разрезаться пополам
  expect(cleanText('ab😀', 3)).toBe('ab\ufffd');
});
