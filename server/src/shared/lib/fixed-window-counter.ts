import { cacheClient } from "./cache.js";

// INCR and EXPIRE as two round trips leave a key with no TTL if the process
// dies or Redis hiccups in between, and a counter with no TTL locks the
// caller out forever. The script makes the pair atomic.
export const INCR_WITH_TTL_SCRIPT = `
local n = redis.call('INCR', KEYS[1])
if n == 1 then
  redis.call('EXPIRE', KEYS[1], ARGV[1])
end
return n
`;

/**
 * Fixed-window counter: the TTL is set only by the first increment, so later
 * hits never extend the window. Errors propagate; callers decide fail-open.
 */
export async function incrementWithTtl(key: string, ttlSeconds: number): Promise<number> {
  const count = await cacheClient.eval(INCR_WITH_TTL_SCRIPT, 1, key, ttlSeconds);
  return Number(count);
}
