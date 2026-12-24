export const REQUESTS_PER_MINUTE = 600;

/** Счётчик в памяти по минутным окнам. IP из ключа никуда не пишется. */
export function rateLimiter(limit: number): (key: string, nowMs: number) => boolean {
  const counts = new Map<string, number>();
  let window = 0;
  return (key, nowMs) => {
    const current = Math.floor(nowMs / 60_000);
    if (current !== window) {
      window = current;
      counts.clear();
    }
    const count = (counts.get(key) ?? 0) + 1;
    counts.set(key, count);
    return count <= limit;
  };
}
