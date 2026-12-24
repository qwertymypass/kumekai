/** Всё, что приходит от посетителей, проходит здесь до записи в базу. */

export type Pii = 'email' | 'phone';
export type Props = Record<string, string | number | boolean>;
export type DroppedProp = { reason: Pii | 'bad_prop_name' | 'too_many_props'; propName: string };

const MAX_STRING = 500;
const MAX_PROPS = 30;
const MAX_PROP_NAME = 64;

// перед @ берётся один знак, а части не пересекаются: время растёт линейно от длины строки
const EMAIL = /[^\s@]@[^\s@]+\.\p{L}{2,}/u;
const PHONE = /^\+?\d{11,15}$/;

export function findPii(value: string): Pii | null {
  if (EMAIL.test(value.replaceAll('%40', '@'))) return 'email';
  if (PHONE.test(value.replace(/[\s()-]/g, ''))) return 'phone';
  return null;
}

/** Строка, которую примет PostgreSQL: без нулевого знака и половинок суррогатных пар. */
export function cleanText(value: string, max = MAX_STRING): string {
  // сначала обрезка: она сама может разрезать пару
  return value.replaceAll('\u0000', '').slice(0, max).replace(/\p{Surrogate}/gu, '\ufffd');
}

function isRandomString(segment: string): boolean {
  if (segment.length < 32) return false;
  if (/^[0-9a-f]+$/.test(segment)) return true;
  return /^[\w-]+$/.test(segment) && /[a-z]/.test(segment) && /[A-Z]/.test(segment) && /\d/.test(segment);
}

function decode(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

function maskSegments(path: string, personal: (segment: string) => boolean): string {
  return path
    .split('/')
    .map((segment) => (personal(decode(segment)) ? ':id' : segment))
    .join('/');
}

const secretSegment = (segment: string) => findPii(segment) === 'email' || isRandomString(segment);

/** Только путь: без параметров и якоря, почта и случайные строки заменены на :id. */
export function cleanPath(raw: string): string {
  const path =
    /^https?:\/\//i.test(raw) && URL.canParse(raw) ? new URL(raw).pathname : raw.split(/[?#]/, 1)[0]!;
  return cleanText(maskSegments(path, secretSegment));
}

/** Домен и путь перехода. null, если это не адрес сайта. */
export function cleanReferrer(raw: string): { host: string; path: string } | null {
  if (!URL.canParse(raw)) return null;
  const url = new URL(raw);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  // в чужих адресах бывают и телефоны: wa.me/79161234567
  const path = maskSegments(url.pathname, (s) => findPii(s) !== null || isRandomString(s));
  return { host: url.hostname, path: cleanText(path) };
}

/** Свойства без личных данных. О выброшенном сообщается без значений. */
export function cleanProps(input: Props): { props: Props; dropped: DroppedProp[] } {
  const kept = new Map<string, string | number | boolean>();
  const dropped: DroppedProp[] = [];
  let extra = false;
  for (const [rawName, value] of Object.entries(input)) {
    const name = cleanText(rawName, Infinity);
    // личные данные бывают и в имени свойства, такое имя нельзя даже записать в причину
    const inName = findPii(name);
    if (inName || name.length > MAX_PROP_NAME) {
      dropped.push({ reason: inName ?? 'bad_prop_name', propName: '' });
      continue;
    }
    // проверка до обрезки: иначе половина адреса на границе осталась бы в базе
    const inValue = typeof value === 'string' ? findPii(value) : null;
    if (inValue) {
      dropped.push({ reason: inValue, propName: name });
    } else if (kept.size >= MAX_PROPS) {
      extra = true;
    } else {
      kept.set(name, typeof value === 'string' ? cleanText(value) : value);
    }
  }
  if (extra) dropped.push({ reason: 'too_many_props', propName: '' });
  return { props: Object.fromEntries(kept), dropped };
}
