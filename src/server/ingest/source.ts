import { cleanReferrer, cleanText, findPii } from './sanitize.js';

export type Utm = { source?: string; medium?: string; campaign?: string };
export type SourceDetail = Utm & { referrer?: string };
export type Source = { source: string; detail: SourceDetail };

const DIRECT = 'Прямые заходы';
const MAX_LABEL = 100;

const UTM_NAMES = new Map([
  ['telegram', 'Telegram'],
  ['vk', 'ВКонтакте'],
]);

const HOSTS: [RegExp, string][] = [
  [/(^|\.)(t\.me|telegram\.org)$/, 'Telegram'],
  [/(^|\.)vk\.com$/, 'ВКонтакте'],
  // только сам поисковик: google.example.com и docs.google.com сюда не попадают
  [/^((www|m)\.)?(yandex|google)\.((com?\.)?[a-z]{2}|com)$/, 'Поиск'],
  [/^(www\.)?bing\.com$/, 'Поиск'],
];

const bare = (host: string) => host.replace(/^www\./, '');

function cleanUtm(utm: Utm): Utm {
  const clean: Utm = {};
  for (const key of ['source', 'medium', 'campaign'] as const) {
    const value = cleanText(utm[key] ?? '', Infinity).trim();
    if (value && !findPii(value)) clean[key] = cleanText(value);
  }
  return clean;
}

function hostLabel(host: string, origins: string[]): string {
  if (origins.some((origin) => bare(new URL(origin).hostname) === bare(host))) return DIRECT;
  return HOSTS.find(([pattern]) => pattern.test(host))?.[1] ?? cleanText(bare(host), MAX_LABEL);
}

/** Откуда пришёл посетитель: метка utm_source, иначе домен перехода. */
export function sourceOf({
  utm = {},
  referrer,
  origins,
}: {
  utm?: Utm;
  referrer?: string;
  origins: string[];
}): Source {
  const marks = cleanUtm(utm);
  const from = referrer ? cleanReferrer(referrer) : null;
  const detail: SourceDetail = { ...(from && { referrer: from.host + from.path }), ...marks };
  const source = marks.source
    ? (UTM_NAMES.get(marks.source.toLowerCase()) ?? cleanText(marks.source, MAX_LABEL))
    : from
      ? hostLabel(from.host, origins)
      : DIRECT;
  return { source, detail };
}
