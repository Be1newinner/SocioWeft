/**
 * The external MCP's Upstash Redis (EXTERNAL_REDIS_REST_URL /
 * EXTERNAL_REDIS_REST_TOKEN), used only for what expires by itself: rate-limit
 * counters and one-time email links. Everything else is in Postgres. Spoken to
 * over Upstash's REST API, so no driver is needed. MemoryRedis is the same in
 * memory, for tests and local runs without Upstash.
 */

export type RedisArg = string | number;

export interface Redis {
  /** One command, e.g. ["HGET", key, field]. */
  cmd<T = unknown>(args: RedisArg[]): Promise<T>;
}

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export class UpstashRedis implements Redis {
  constructor(
    private readonly url: string,
    private readonly token: string,
    private readonly fetchImpl: FetchLike = fetch,
  ) {}

  async cmd<T = unknown>(args: RedisArg[]): Promise<T> {
    const res = await this.fetchImpl(this.url, {
      method: "POST",
      headers: { authorization: `Bearer ${this.token}`, "content-type": "application/json" },
      body: JSON.stringify(args.map(String)),
      // A hung Redis must not hold a request until the function's time limit.
      signal: AbortSignal.timeout(8_000),
    });
    const body = (await res.json().catch(() => ({}))) as { result?: T; error?: string };
    if (!res.ok || body.error) throw new Error(`Redis ${String(args[0])} failed: ${body.error ?? res.status}`);
    return body.result as T;
  }
}

/** Enough of Redis for the store, in memory. */
export class MemoryRedis implements Redis {
  private data = new Map<string, unknown>();
  private expires = new Map<string, number>();

  constructor(private readonly now: () => number = Date.now) {}

  private live(key: string): unknown {
    const until = this.expires.get(key);
    if (until !== undefined && until <= this.now()) {
      this.data.delete(key);
      this.expires.delete(key);
    }
    return this.data.get(key);
  }

  private hash(key: string): Map<string, string> {
    let h = this.live(key) as Map<string, string> | undefined;
    if (!h) this.data.set(key, (h = new Map()));
    return h;
  }

  private list(key: string): string[] {
    let l = this.live(key) as string[] | undefined;
    if (!l) this.data.set(key, (l = []));
    return l;
  }

  private set(key: string): Set<string> {
    let s = this.live(key) as Set<string> | undefined;
    if (!s) this.data.set(key, (s = new Set()));
    return s;
  }

  async cmd<T = unknown>(raw: RedisArg[]): Promise<T> {
    const [name, key, ...rest] = raw.map(String);
    const r = (v: unknown) => v as T;
    switch (name.toUpperCase()) {
      case "GET":
        return r((this.live(key) as string | undefined) ?? null);
      case "SET": {
        const nx = rest.includes("NX");
        if (nx && this.live(key) !== undefined) return r(null);
        this.data.set(key, rest[0]);
        const ex = rest.indexOf("EX");
        if (ex >= 0) this.expires.set(key, this.now() + Number(rest[ex + 1]) * 1000);
        else this.expires.delete(key);
        return r("OK");
      }
      case "DEL":
        return r([key, ...rest].filter((k) => this.data.delete(k)).length);
      case "INCRBY": {
        const n = Number(this.live(key) ?? 0) + Number(rest[0]);
        this.data.set(key, String(n));
        return r(n);
      }
      case "INCR": {
        const n = Number(this.live(key) ?? 0) + 1;
        this.data.set(key, String(n));
        return r(n);
      }
      case "TTL": {
        if (this.live(key) === undefined) return r(-2);
        const until = this.expires.get(key);
        return r(until === undefined ? -1 : Math.ceil((until - this.now()) / 1000));
      }
      case "EXPIRE":
        if (this.live(key) === undefined) return r(0);
        this.expires.set(key, this.now() + Number(rest[0]) * 1000);
        return r(1);
      case "HSET": {
        const h = this.hash(key);
        for (let i = 0; i < rest.length; i += 2) h.set(rest[i], rest[i + 1]);
        return r(rest.length / 2);
      }
      case "HGET":
        return r((this.live(key) as Map<string, string> | undefined)?.get(rest[0]) ?? null);
      case "HDEL": {
        const h = this.live(key) as Map<string, string> | undefined;
        return r(rest.filter((f) => h?.delete(f)).length);
      }
      case "HGETALL": {
        const h = this.live(key) as Map<string, string> | undefined;
        return r(h ? [...h].flat() : []);
      }
      case "LPUSH": {
        const l = this.list(key);
        l.unshift(...rest.reverse());
        return r(l.length);
      }
      case "LTRIM": {
        const l = this.list(key);
        this.data.set(key, l.slice(Number(rest[0]), Number(rest[1]) + 1));
        return r("OK");
      }
      case "LRANGE": {
        const l = (this.live(key) as string[] | undefined) ?? [];
        const end = Number(rest[1]);
        return r(l.slice(Number(rest[0]), end < 0 ? l.length + end + 1 : end + 1));
      }
      case "SADD": {
        const s = this.set(key);
        const before = s.size;
        rest.forEach((m) => s.add(m));
        return r(s.size - before);
      }
      case "SMEMBERS":
        return r([...((this.live(key) as Set<string> | undefined) ?? [])]);
      default:
        throw new Error(`MemoryRedis: ${name} isn't supported`);
    }
  }
}
