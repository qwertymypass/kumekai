import { describe, expect, test } from 'vitest';
import { cleanPath, cleanProps, cleanReferrer, cleanText, findPii } from '../../src/server/ingest/sanitize.js';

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
  // UUID в любом регистре
  ['/r/3f9a1c5e-7b2d-4f60-81a3-c5e7f9b1d3f5', '/r/:id'],
  ['/r/3F9A1C5E-7B2D-4F60-81A3-C5E7F9B1D3F5', '/r/:id'],
  ['/v/3F9A1C5E7B2D4F6081A3C5E7F9B1D3F5', '/v/:id'],
  ['/v/3F9A1C5E7B2D4F6081A3c5e7f9b1d3f5aa', '/v/:id'],
  ['/j/eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2ln-bmF0_dXJl', '/j/:id'],
  ['/t/k3j9x0q2m5n8b1v4c7z6l0p9o8i7u6y5', '/t/:id'],
  ['/t/live_51h8xk2abcdefghijklmnopqrstuvwx', '/t/:id'],
  // Prisma CUID и ULID в динамических маршрутах
  ['/chat/cmoynd7jl0027bgx4gncqtzqa', '/chat/:id'],
  ['/chat/cmx5svctt004q1yoeujfmz13t', '/chat/:id'],
  ['/item/01ARZ3NDEKTSV4RRFFQ69G5FAV', '/item/:id'],
  // читаемые адреса остаются
  ['/lesson/linear-algebra-vectors-and-matrices-01', '/lesson/linear-algebra-vectors-and-matrices-01'],
  ['/lesson/vvedenie_v_lineinuyu_algebru_i_matritsy', '/lesson/vvedenie_v_lineinuyu_algebru_i_matritsy'],
  ['/files/jquery.min.js', '/files/jquery.min.js'],
  ['/v/3F9A1C5E7B2D4F6081A3C5E7F9B1D3F', '/v/3F9A1C5E7B2D4F6081A3C5E7F9B1D3F'],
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

  test('прячет в пути то же, что и cleanPath', () => {
    expect(cleanReferrer('https://a.ru/r/3F9A1C5E-7B2D-4F60-81A3-C5E7F9B1D3F5')?.path).toBe('/r/:id');
  });

  test.each(['', 'не адрес', 'javascript:alert(1)', 'android-app://org.telegram.messenger'])(
    'не адрес сайта: %s',
    (raw) => expect(cleanReferrer(raw)).toBe(null),
  );
});

describe('cleanProps', () => {
  test.each([
    ['https://a.ru/reset?token=SECRET#x', 'https://a.ru/reset'],
    ['HTTP://user:pw@A.ru:8080/u/ivan@mail.ru?email=ivan@mail.ru', 'http://a.ru:8080/u/:id'],
    ['https://a.ru/r/3f9a1c5e-7b2d-4f60-81a3-c5e7f9b1d3f5', 'https://a.ru/r/:id'],
    ['https://a.ru', 'https://a.ru/'],
    // не адрес целиком: обычная строка
    ['см. https://a.ru/?q=1', 'см. https://a.ru/?q=1'],
    // телефон и случайная строка в пути чужой ссылки
    ['https://wa.me/79161234567', 'https://wa.me/:id'],
    ['https://t.me/+79161234567', 'https://t.me/:id'],
    // параметры уходят, даже если адрес записан неряшливо
    ['https://a.ru/?q=1 и ещё', 'https://a.ru/'],
    ['  https://a.ru/x?token=SECRET ', 'https://a.ru/x'],
    ['https://a.ru/x?q=a SECRET', 'https://a.ru/x'],
    ['https://a.ru:99999/x?token=SECRET', 'https://a.ru:99999/x'],
    ['https://a.ru:abc/u/79161234567#SECRET', 'https://a.ru:abc/u/:id'],
    ['/reset?token=SECRET', '/reset'],
    [' /reset#SECRET', '/reset'],
    ['/u/ivan@mail.ru?x=1', '/u/:id'],
    ['что? где?', 'что? где?'],
  ])('адрес в свойстве %s', (value, out) => {
    expect(cleanProps({ href: value })).toEqual({ props: { href: out }, dropped: [] });
  });

  test.each([
    ['tel:+79161234567', 'phone'],
    [' TEL:88001234567', 'phone'],
    ['mailto:boss', 'email'],
    ['mailto:ivan@mail.ru?subject=x', 'email'],
  ])('ссылка %s выбрасывается', (value, reason) => {
    expect(cleanProps({ href: value })).toEqual({ props: {}, dropped: [{ reason, propName: 'href' }] });
  });

  test.each([79161234567, 89161234567])('телефон числом %s выбрасывается', (value) => {
    expect(cleanProps({ tel: value })).toEqual({
      props: {},
      dropped: [{ reason: 'phone', propName: 'tel' }],
    });
  });

  test.each([1798113600000, 7916123456, 791612345678, 12345678901, 79161234567.5, -79161234567])(
    'обычное число %s остаётся',
    (value) => expect(cleanProps({ n: value }).props).toEqual({ n: value }),
  );
});

test('нулевой знак убирается до проверок: проверяется то же, что пишется', () => {
  const hex = '3f9a1c5e7b2d4f60\u000081a3c5e7f9b1d3f5';
  expect(findPii('ivan@mail.\u0000ru')).toBe('email');
  expect(cleanProps({ a: 'ivan@mail.\u0000ru', b: '+7916\u00001234567', 'c@d.\u0000ru': 1 }).props).toEqual({});
  expect(cleanPath(`/v/${hex}`)).toBe('/v/:id');
  expect(cleanPath('/v/3f9a1c5e7b2d4f60%0081a3c5e7f9b1d3f5')).toBe('/v/:id');
  expect(cleanReferrer(`https://a.ru/v/${hex}`)?.path).toBe('/v/:id');
  expect(cleanProps({ href: `ht\u0000tps://a.ru/v/${hex}?q` }).props).toEqual({ href: 'https://a.ru/v/:id' });
});

test('cleanText убирает то, что не принимает база, и обрезает', () => {
  expect(cleanText('a\u0000b\ud800c😀')).toBe('ab\ufffdc😀');
  // пара не должна разрезаться пополам
  expect(cleanText('ab😀', 3)).toBe('ab\ufffd');
});
