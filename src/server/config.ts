export type Config = {
  port: number;
  databasePath: string;
  /** Предел памяти базы, например 256MB. */
  databaseMemory: string;
  publicUrl: string;
  ownerPassword: string;
  trustProxy: boolean;
};

type Env = Record<string, string | undefined>;

export function loadConfig(env: Env): Config {
  return {
    port: port(env.PORT),
    databasePath: required(env, 'DATABASE_PATH'),
    databaseMemory: memory(env.DATABASE_MEMORY || '256MB'),
    publicUrl: publicUrl(required(env, 'PUBLIC_URL')),
    ownerPassword: ownerPassword(required(env, 'OWNER_PASSWORD')),
    trustProxy: flag(env, 'TRUST_PROXY'),
  };
}

// Значения в тексты ошибок не попадают: среди них пароли

function required(env: Env, name: string): string {
  const value = env[name];
  if (!value) throw new Error(`Не задана переменная ${name}`);
  return value;
}

function port(raw: string | undefined): number {
  const value = Number(raw || 4400);
  if (!Number.isInteger(value) || value < 1 || value > 65535) {
    throw new Error('PORT должен быть числом от 1 до 65535');
  }
  return value;
}

function memory(value: string): string {
  if (!/^\d+(MB|GB)$/.test(value)) throw new Error('DATABASE_MEMORY должен быть вида 256MB или 1GB');
  return value;
}

/** Без косой черты в конце: к адресу дописывают пути. */
function publicUrl(raw: string): string {
  if (!/^https?:\/\//.test(raw) || !URL.canParse(raw)) {
    throw new Error('PUBLIC_URL должен быть адресом http:// или https://');
  }
  return raw.replace(/\/+$/, '');
}

function ownerPassword(value: string): string {
  if (value.length < 12) throw new Error('OWNER_PASSWORD должен быть не короче 12 символов');
  return value;
}

function flag(env: Env, name: string): boolean {
  const value = env[name] || 'false';
  if (value === 'true' || value === '1') return true;
  if (value === 'false' || value === '0') return false;
  throw new Error(`${name} должен быть true или false`);
}
