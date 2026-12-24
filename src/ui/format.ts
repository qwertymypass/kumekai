import { formatCount, formatRate } from '../server/query/refs.js';
import type { Rate } from '../server/query/types.js';

export { formatCount, formatRate };
export const rateText = (rate: Rate | null | undefined) =>
  rate && rate.value !== null ? formatRate(rate.value) : '–';

const make = (options: Intl.DateTimeFormatOptions) => (at: string, timeZone?: string) =>
  new Intl.DateTimeFormat('ru', { ...options, timeZone }).format(new Date(at));
export const day = make({ day: 'numeric', month: 'long' });
export const shortDay = make({ day: 'numeric', month: 'short' });
export const time = make({ hour: '2-digit', minute: '2-digit' });
export const moment = (at: string) => `${day(at)}, ${time(at)}`;
export const isToday = (at: string) => new Date(at).toDateString() === new Date().toDateString();

const UNITS: [number, Intl.RelativeTimeFormatUnit][] = [
  [86_400, 'day'],
  [3_600, 'hour'],
  [60, 'minute'],
  [1, 'second'],
];
export function ago(at: string): string {
  const seconds = Math.max(0, Math.round((Date.now() - Date.parse(at)) / 1000));
  const [size, unit] = UNITS.find(([s]) => seconds >= s) ?? UNITS[3]!;
  return new Intl.RelativeTimeFormat('ru', { numeric: 'auto' }).format(-Math.floor(seconds / size), unit);
}

/** «Claude Code» → CC, «Codex» → Co. */
export function initials(name: string): string {
  const words = name.trim().split(/[\s_-]+/);
  return words.length > 1 ? words.slice(0, 2).map((w) => [...w][0]!.toUpperCase()).join('') : [...name].slice(0, 2).join('');
}
