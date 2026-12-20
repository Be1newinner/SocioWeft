import { Ratelimit } from "@upstash/ratelimit";
import { Redis as UpstashRedisClient } from "@upstash/redis";
import type { Redis } from "./redis.js";

/**
 * Rate limits: "at most `max` attempts per `windowSeconds`" for a key such as
 * `login:ip:1.2.3.4`. On Vercel this is Upstash Ratelimit (@upstash/ratelimit)
 * on the app's own Upstash Redis; tests and local runs without Upstash count
 * in the in-memory Redis with the same fixed-window rule.
 */
export interface RateLimiter {
  /** Counts one attempt; true while under `max` attempts in the current window. */
  hit(key: string, max: number, windowSeconds: number): Promise<boolean>;
}

/** Every limiter key starts with this, as the hand-rolled counters did. */
export const LIMIT_PREFIX = "mcpx:limit";

/** A fixed window counted with INCR and EXPIRE on any Redis (MemoryRedis in tests). */
export class CounterLimiter implements RateLimiter {
  constructor(private readonly redis: Redis) {}

  async hit(key: string, max: number, windowSeconds: number): Promise<boolean> {
    const k = `${LIMIT_PREFIX}:${key}`;
    const n = await this.redis.cmd<number>(["INCR", k]);
    // INCR and EXPIRE are two calls: if the EXPIRE after the first INCR was lost,
    // the counter would never expire. Over the limit, make sure it has a lifetime.
    if (n === 1 || (n > max && (await this.redis.cmd<number>(["TTL", k])) === -1)) await this.redis.cmd(["EXPIRE", k, windowSeconds]);
    return n <= max;
  }
}

/**
 * Upstash Ratelimit, fixed window, so every limit keeps the same numbers it
 * had. One Ratelimit per (max, window) pair, made on first use; analytics off.
 */
export class UpstashLimiter implements RateLimiter {
  private readonly client: UpstashRedisClient;
  private readonly limiters = new Map<string, Ratelimit>();

  constructor(url: string, token: string, client?: UpstashRedisClient) {
    this.client = client ?? new UpstashRedisClient({ url, token, enableTelemetry: false });
  }

  private limiter(max: number, windowSeconds: number): Ratelimit {
    const id = `${max}:${windowSeconds}`;
    let l = this.limiters.get(id);
    if (!l) {
      l = new Ratelimit({
        redis: this.client,
        limiter: Ratelimit.fixedWindow(max, `${windowSeconds} s`),
        prefix: `${LIMIT_PREFIX}:${max}:${windowSeconds}`,
        analytics: false,
        ephemeralCache: false,
      });
      this.limiters.set(id, l);
    }
    return l;
  }

  async hit(key: string, max: number, windowSeconds: number): Promise<boolean> {
    const { success } = await this.limiter(max, windowSeconds).limit(key);
    return success;
  }
}
