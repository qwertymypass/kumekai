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

const SECRET_SHAPES = [
  // UUID
  /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i,
  /^[0-9a-f]{32,}$/i,
  // JWT
  /^eyJ[\w-]*\.[\w-]+\.[\w-]+$/,
  // сплошной кусок без дефисов хотя бы с одной цифрой
  /^(?=.*\d)\w{32,}$/,
];

function isRandomString(segment: string): boolean {
  if (SECRET_SHAPES.some((shape) => shape.test(segment))) return true;
  // base64url с дефисами: отличается от читаемого адреса разным регистром и цифрами
  return /^[\w-]{32,}$/.test(segment) && /[a-z]/.test(segment) && /[A-Z]/.test(segment) && /\d/.test(segment);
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

/** Значение, целиком являющееся адресом, без параметров и якоря; остальное как есть. */
function stripUrl(value: string): string {
  if (!/^https?:\/\/\S+$/i.test(value) || !URL.canParse(value)) return value;
  // сайты часто шлют location.href; логин и пароль из адреса тоже уходят
  const url = new URL(value);
  return `${url.protocol}//${url.host}${cleanPath(url.pathname)}`;
}

// российский номер, присланный числом; 13 знаков времени в миллисекундах сюда не попадают
const isPhoneNumber = (value: number) => /^[78]9\d{9}$/.test(String(value));

function cleanValue(value: string | number | boolean): { value: typeof value } | { reason: Pii } {
  if (typeof value === 'number' && isPhoneNumber(value)) return { reason: 'phone' };
  if (typeof value !== 'string') return { value };
  const stripped = stripUrl(value);
  // проверка до обрезки: иначе половина адреса на границе осталась бы в базе
  const reason = findPii(stripped);
  return reason ? { reason } : { value: cleanText(stripped) };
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
    const clean = cleanValue(value);
    if ('reason' in clean) {
      dropped.push({ reason: clean.reason, propName: name });
    } else if (kept.size >= MAX_PROPS) {
      extra = true;
    } else {
      kept.set(name, clean.value);
    }
  }
  if (extra) dropped.push({ reason: 'too_many_props', propName: '' });
  return { props: Object.fromEntries(kept), dropped };
}
