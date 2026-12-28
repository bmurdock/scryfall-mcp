import { describe, expect, it, vi } from "vitest";
import { RateLimiter } from "../src/services/rate-limiter.js";
import { ScryfallClient } from "../src/services/scryfall-client.js";
import { expectLog } from "./helpers/expected-logs.js";

describe("RateLimiter 429 handling", () => {
  it.each([
    [undefined, 30], ["invalid", 30], ["1", 30], ["75", 75],
  ] as const)("blocks all endpoints after a 429 with Retry-After %s", async (header, seconds) => {
    vi.useFakeTimers();
    const limiter = new RateLimiter(100);
    const client = new ScryfallClient(limiter);
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response("slow down", {
        status: 429, headers: header ? { "Retry-After": header } : {},
      }))
      .mockResolvedValueOnce(Response.json({ data: [] }));
    vi.stubGlobal("fetch", fetchMock);
    expectLog("warn", "Rate limit exceeded", { operation: "scryfall_request" });
    try {
      const first = client.getRandomCard().catch(error => error);
      const next = client.getSets();
      await vi.advanceTimersByTimeAsync(0);
      expect(await first).toMatchObject({ code: "RATE_LIMIT_ERROR", retryAfter: seconds });
      expect(limiter.getStatus()).toMatchObject({ consecutiveErrors: 1, circuitOpen: false });
      await vi.advanceTimersByTimeAsync(seconds * 1000 - 1);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      await expect(next).resolves.toEqual([]);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    } finally {
      client.destroy();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it("clears pending 429 throttle state on reset", async () => {
    vi.useFakeTimers();
    try {
      const limiter = new RateLimiter(100, 3, 2, 1_000);
      const baseTime = Date.now();
      const startedAt: number[] = [];

      limiter.recordError(429);
      limiter.handleRateLimitResponse("5");
      limiter.reset();

      const afterReset = limiter.execute(async () => {
        startedAt.push(Date.now() - baseTime);
        return "after-reset";
      });

      await vi.advanceTimersByTimeAsync(0);
      await expect(afterReset).resolves.toBe("after-reset");
      expect(startedAt).toEqual([0]);
    } finally {
      vi.useRealTimers();
    }
  });
});
