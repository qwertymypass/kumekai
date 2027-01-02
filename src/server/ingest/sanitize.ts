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

// нулевой знак база не принимает; убирается до проверок, чтобы проверялось то же, что пишется
const stripNul = (value: string) => value.replaceAll('\u0000', '');

export function findPii(value: string): Pii | null {
  const text = stripNul(value);
  if (EMAIL.test(text.replaceAll('%40', '@'))) return 'email';
  if (PHONE.test(text.replace(/[\s()-]/g, ''))) return 'phone';
  return null;
}

/** Строка, которую примет база: без нулевого знака и половинок суррогатных пар. */
export function cleanText(value: string, max = MAX_STRING): string {
  // сначала обрезка: она сама может разрезать пару
  return stripNul(value).slice(0, max).replace(/\p{Surrogate}/gu, '\ufffd');
}

const SECRET_SHAPES = [
  // UUID
  /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i,
  /^[0-9a-f]{32,}$/i,
  // Prisma CUID (25 символов, начинается с c, содержит цифры)
  /^c(?=.*\d)[a-z0-9]{24}$/,
  // ULID (26 символов Crockford base32 с цифрами)
  /^(?=.*\d)[0-7][0-9A-HJKMNP-TV-Z]{25}$/i,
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
    .map((segment) => (personal(stripNul(decode(segment))) ? ':id' : segment))
    .join('/');
}

// в своих путях прячутся почта и случайные строки, в чужих ссылках ещё и телефоны
const secretSegment = (segment: string) => findPii(segment) === 'email' || isRandomString(segment);
const foreignSegment = (segment: string) => findPii(segment) !== null || isRandomString(segment);

/** Только путь: без параметров и якоря, почта и случайные строки заменены на :id. */
export function cleanPath(raw: string): string {
  const input = stripNul(raw);
  const path =
    /^https?:\/\//i.test(input) && URL.canParse(input)
      ? new URL(input).pathname
      : input.split(/[?#]/, 1)[0]!;
  return cleanText(maskSegments(path, secretSegment));
}

/** Ссылка без параметров и якоря; всё, что на ссылку не похоже, возвращается как есть. */
function cleanLink(value: string): string {
  const link = value.trim();
  if (/^https?:\/\//i.test(link)) {
    // сайты часто шлют location.href. Обрезка до разбора: она нужна и неразборчивому адресу
    const bare = link.split(/[?#]/, 1)[0]!;
    if (!URL.canParse(bare)) return maskSegments(bare, foreignSegment);
    // логин и пароль из адреса тоже уходят
    const url = new URL(bare);
    return `${url.protocol}//${url.host}${maskSegments(url.pathname, foreignSegment)}`;
  }
  // относительная ссылка на свой же сайт
  const relative = link.startsWith('/') && !link.startsWith('//') && /[?#]/.test(link);
  return relative ? cleanPath(link) : value;
}

// российский номер из 11 цифр; 13 знаков времени в миллисекундах сюда не попадают
const isRussianPhone = (digits: string) => /^[78]9\d{9}$/.test(digits);

/** Вместо внутреннего номера прислали почту или телефон. */
export function isPersonalUserId(userId: string): boolean {
  const value = userId.trim();
  if (value.includes('@') || isRussianPhone(value)) return true;
  // прочие числа бывают обычными номерами, телефоном считается только записанный с плюсом
  const found = findPii(value);
  return found === 'email' || (found === 'phone' && value.startsWith('+'));
}

// ссылки, в которых кроме личных данных ничего нет
const CONTACT_LINKS: [RegExp, Pii][] = [
  [/^tel:/i, 'phone'],
  [/^mailto:/i, 'email'],
];

function cleanValue(value: string | number | boolean): { value: typeof value } | { reason: Pii } {
  if (typeof value === 'number' && isRussianPhone(String(value))) return { reason: 'phone' };
  if (typeof value !== 'string') return { value };
  const text = stripNul(value);
  const contact = CONTACT_LINKS.find(([scheme]) => scheme.test(text.trim()));
  if (contact) return { reason: contact[1] };
  const link = cleanLink(text);
  // проверка до обрезки: иначе половина адреса на границе осталась бы в базе
  const reason = findPii(link);
  return reason ? { reason } : { value: cleanText(link) };
}

/** Домен и путь перехода. null, если это не адрес сайта. */
export function cleanReferrer(raw: string): { host: string; path: string } | null {
  const input = stripNul(raw);
  if (!URL.canParse(input)) return null;
  const url = new URL(input);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  // в чужих адресах бывают и телефоны: wa.me/79161234567
  const path = maskSegments(url.pathname, foreignSegment);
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
