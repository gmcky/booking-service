import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../shared/lib/cache.js", () => ({
  cacheClient: {
    eval: vi.fn(),
    incr: vi.fn(),
    expire: vi.fn(),
  },
}));

import { cacheClient } from "../../shared/lib/cache.js";
import { incrementWithTtl, INCR_WITH_TTL_SCRIPT } from "../../shared/lib/fixed-window-counter.js";

const mockCache = cacheClient as unknown as {
  eval: ReturnType<typeof vi.fn>;
  incr: ReturnType<typeof vi.fn>;
  expire: ReturnType<typeof vi.fn>;
};

describe("incrementWithTtl", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("increments and sets the ttl in a single atomic eval call", async () => {
    mockCache.eval.mockResolvedValue(1);

    const result = await incrementWithTtl("some:key", 900);

    expect(result).toBe(1);
    expect(mockCache.eval).toHaveBeenCalledTimes(1);
    expect(mockCache.eval).toHaveBeenCalledWith(INCR_WITH_TTL_SCRIPT, 1, "some:key", 900);
  });

  it("sets the expiry only on the first increment, inside the script", () => {
    expect(INCR_WITH_TTL_SCRIPT).toContain("redis.call('INCR', KEYS[1])");
    expect(INCR_WITH_TTL_SCRIPT).toMatch(
      /if n == 1 then\s+redis\.call\('EXPIRE', KEYS\[1\], ARGV\[1\]\)/,
    );
  });

  it("never issues a separate incr or expire round trip", async () => {
    mockCache.eval.mockResolvedValue(4);

    await incrementWithTtl("some:key", 60);

    expect(mockCache.incr).not.toHaveBeenCalled();
    expect(mockCache.expire).not.toHaveBeenCalled();
  });

  it("returns the counter value from redis", async () => {
    mockCache.eval.mockResolvedValue(7);

    await expect(incrementWithTtl("some:key", 60)).resolves.toBe(7);
  });

  it("propagates redis errors so callers keep their own fail-open handling", async () => {
    mockCache.eval.mockRejectedValue(new Error("redis down"));

    await expect(incrementWithTtl("some:key", 60)).rejects.toThrow("redis down");
  });
});
