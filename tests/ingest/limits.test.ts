import { expect, test } from 'vitest';
import { rateLimiter } from '../../src/server/ingest/limits.js';

test('лимит обновляется каждую минуту', () => {
  const allow = rateLimiter(2);
  const at = (ms: number) => allow('a', ms);
  expect([at(0), at(1), at(2), at(60_000)]).toEqual([true, true, false, true]);
});
