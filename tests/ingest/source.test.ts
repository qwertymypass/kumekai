import { expect, test } from 'vitest';
import { sourceOf } from '../../src/server/ingest/source.js';

const origins = ['https://krugozor.tech'];

test('источники', () => {
  expect(sourceOf({ utm: { source: 'telegram' }, origins }).source).toBe('Telegram');
  expect(sourceOf({ referrer: 'https://yandex.ru/search?text=x', origins }).source).toBe('Поиск');
  expect(sourceOf({ referrer: 'https://krugozor.tech/today', origins }).source).toBe('Прямые заходы');
});

test.each([
  ['https://t.me/channel', 'Telegram'],
  ['https://web.telegram.org/', 'Telegram'],
  ['https://m.vk.com/wall1', 'ВКонтакте'],
  ['https://away.vk.com/away.php', 'ВКонтакте'],
  ['https://www.google.com.tr/', 'Поиск'],
  ['https://google.co.uk/', 'Поиск'],
  ['https://www.bing.com/search', 'Поиск'],
  ['https://www.habr.com/ru/1', 'habr.com'],
  ['https://google.evil.example.com/', 'google.evil.example.com'],
  ['https://www.krugozor.tech/', 'Прямые заходы'],
  ['', 'Прямые заходы'],
  [undefined, 'Прямые заходы'],
])('переход с %s', (referrer, source) => {
  expect(sourceOf({ referrer, origins }).source).toBe(source);
});

test('utm важнее перехода и приводится к общим названиям', () => {
  const referrer = 'https://yandex.ru/';
  expect(sourceOf({ utm: { source: 'VK' }, referrer, origins }).source).toBe('ВКонтакте');
  expect(sourceOf({ utm: { source: 'newsletter' }, referrer, origins }).source).toBe('newsletter');
  expect(sourceOf({ utm: { medium: 'cpc' }, referrer, origins }).source).toBe('Поиск');
});

test('в подробностях очищенный переход и метки', () => {
  const { detail } = sourceOf({
    utm: { source: 'mail', medium: 'email', campaign: 'spring' },
    referrer: 'https://a.ru/u/ivan@mail.ru?token=T',
    origins,
  });
  expect(detail).toEqual({ referrer: 'a.ru/u/:id', source: 'mail', medium: 'email', campaign: 'spring' });
});

test('личные данные из меток не берутся', () => {
  const result = sourceOf({
    utm: { source: 'ivan@mail.ru', campaign: '+7 916 123-45-67', medium: 'email' },
    origins,
  });
  expect(result).toEqual({ source: 'Прямые заходы', detail: { medium: 'email' } });
});

test('нулевой знак не прячет личные данные в метках', () => {
  const result = sourceOf({ utm: { source: 'ivan@mail.\u0000ru', campaign: '+7916\u00001234567' }, origins });
  expect(result).toEqual({ source: 'Прямые заходы', detail: {} });
});

test('название источника не длиннее 100 знаков', () => {
  expect(sourceOf({ utm: { source: 'x'.repeat(300) }, origins }).source).toHaveLength(100);
  const host = `${'a'.repeat(60)}.${'b'.repeat(60)}.com`;
  expect(sourceOf({ referrer: `https://${host}/`, origins }).source).toHaveLength(100);
});
