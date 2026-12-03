import { createHash } from 'node:crypto';

import { rateLimit as hiveRateLimit } from '@hivemagnus/hive-common/hono';
import {
  addressKey,
  createRateLimiter,
  enforceRateLimit,
  resolveClientAddress,
  trustedProxies,
  type ClientAddressDecision,
  type RateLimiter,
  type RateLimitRefusal,
  type RateLimitResult,
  type RateLimitStore,
  type TrustedProxies
} from '@hivemagnus/hive-common/rate-limit';
import type { Context, MiddlewareHandler } from 'hono';
import { routePath } from 'hono/route';
import { createClient } from 'redis';

import type { AppHonoEnv } from './app.js';
import type { AppEnv } from './env.js';
import { LocalAttemptCounters, SignInThrottle, type AttemptCounters } from './sign-in-throttle.js';

type CounterKind = 'account' | 'source';
type ProxyDecision = 'direct_untrusted' | 'trusted_forwarded' | 'trusted_without_forwarding' | 'trusted_invalid_forwarding';
type RedisClient = ReturnType<typeof createClient>;
/** The part of a Redis client the shared counter needs. */
export type RedisEval = Pick<RedisClient, 'eval'>;
/** The part of a Redis client the sign-in attempt counters need. */
export type RedisCounters = Pick<RedisClient, 'eval' | 'get' | 'del'>;

export type AbuseControlTelemetry = {
  backend: 'local' | 'redis';
  cross_instance_consistent: boolean;
  source_checks: number;
  account_checks: number;
  source_throttles: number;
  account_throttles: number;
  local_evictions: number;
  trusted_proxy_decisions: Record<ProxyDecision, number>;
  redis_errors: number;
};

const WINDOW_MS = 60_000;
const GENERAL_SOURCE_LIMIT = 240;
// Routes that spend password-hashing work or test a secret share the stricter per-address budget.
// Sign-in is not among them: it counts failed attempts only (see `SignInThrottle`).
const CREDENTIAL_ROUTES = new Set([
  'POST /api/v4/users',
  'PUT /api/v4/users/:user_id/password',
  'POST /admin/users/:id/reset-password'
]);
/** New WebSocket handshakes one address may start per minute. */
export const WEBSOCKET_UPGRADE_SOURCE_LIMIT = 120;
const REDIS_INCREMENT_SCRIPT = `
local count = redis.call('INCR', KEYS[1])
if count == 1 then redis.call('PEXPIRE', KEYS[1], ARGV[1]) end
local ttl = redis.call('PTTL', KEYS[1])
return {count, ttl}
`;
// Gives back one counted attempt, never below zero and without creating or extending a window.
const REDIS_DECREMENT_SCRIPT = `
local count = tonumber(redis.call('GET', KEYS[1]) or '0')
if count > 1 then return redis.call('DECR', KEYS[1]) end
if count == 1 then redis.call('DEL', KEYS[1]) end
return 0
`;
// HiveCommon reports how it attributed a request; the telemetry keeps ChatterMost's names.
const PROXY_DECISIONS: Record<ClientAddressDecision, ProxyDecision> = {
  direct: 'direct_untrusted',
  unknown_peer: 'direct_untrusted',
  forwarded: 'trusted_forwarded',
  proxy_without_forwarding: 'trusted_without_forwarding',
  invalid_forwarding: 'trusted_invalid_forwarding'
};

/**
 * `TRUSTED_PROXIES` as HiveCommon's trusted-proxy set: addresses, CIDR ranges and the presets
 * `loopback`, `private` and `linklocal`. Empty trusts no proxy. A bad entry fails startup.
 */
export function parseTrustedProxies(configuration: string): TrustedProxies {
  try {
    return trustedProxies(configuration);
  } catch (error) {
    throw new Error(`Invalid TRUSTED_PROXIES entry: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
}

/**
 * A fixed-window counter shared through Redis, as a HiveCommon `RateLimitStore`: `limit` events
 * per key per window, counted by one atomic script. Keys hold a digest, never the raw key.
 * Throws when Redis does; the caller decides the fallback.
 */
/**
 * The budget key for a client address. An IPv4 address is its own key. IPv6 clients are grouped
 * by /64, because one host usually holds a whole /64 and would otherwise get a fresh budget for
 * every address it picks.
 */
export function clientAddressKey(address: string): string {
  return addressKey(address);
}

/** The budget key of the client behind a WebSocket upgrade, which bypasses the HTTP middleware. */
export function upgradeSourceKey(request: { peer: string | null | undefined; forwardedFor: string | readonly string[] | null | undefined }, trusted: TrustedProxies): string {
  return clientAddressKey(resolveClientAddress({ peer: request.peer, forwardedFor: request.forwardedFor, trusted }).address);
}

export function createRedisRateLimitStore(options: { client: RedisEval; kind: CounterKind; limit: number; windowMs?: number }): RateLimitStore {
  const windowMs = options.windowMs ?? WINDOW_MS;
  return {
    async consume(key: string): Promise<RateLimitResult> {
      const digest = createHash('sha256').update(key).digest('hex');
      const reply = await options.client.eval(REDIS_INCREMENT_SCRIPT, { keys: [`chattermost:rate-limit:${options.kind}:${digest}`], arguments: [String(windowMs)] });
      if (!Array.isArray(reply)) throw new Error('Unexpected rate-limit script reply');
      const count = Number(reply[0]);
      const ttl = Math.max(1, Number(reply[1]));
      const allowed = count <= options.limit;
      return { allowed, limit: options.limit, remaining: Math.max(0, options.limit - count), retryAfterMs: allowed ? 0 : ttl, resetMs: ttl };
    }
  };
}

/**
 * Fixed-window attempt counts shared through Redis, for the sign-in throttle. Keys hold a digest,
 * never an account name or address. Throws when Redis does; the caller decides the fallback.
 */
export function createRedisAttemptCounters(client: RedisCounters): AttemptCounters {
  const name = (scope: string, key: string): string => `chattermost:sign-in:${scope}:${createHash('sha256').update(key).digest('hex')}`;
  return {
    async add(scope, key, windowMs) {
      const reply = await client.eval(REDIS_INCREMENT_SCRIPT, { keys: [name(scope, key)], arguments: [String(windowMs)] });
      if (!Array.isArray(reply)) throw new Error('Unexpected rate-limit script reply');
      return { count: Number(reply[0]), resetMs: Math.max(1, Number(reply[1])) };
    },
    async remove(scope, key) {
      await client.eval(REDIS_DECREMENT_SCRIPT, { keys: [name(scope, key)], arguments: [] });
    },
    async count(scope, key) {
      return Number((await client.get(name(scope, key))) ?? 0);
    },
    async clear(scope, key) {
      await client.del(name(scope, key));
    }
  };
}

export class AbuseControl {
  private readonly localTelemetry: AbuseControlTelemetry = emptyTelemetry('local');
  private readonly localLimiters = new Map<string, RateLimiter>();
  private readonly stores = new Map<string, RateLimitStore>();
  private readonly localAttempts: LocalAttemptCounters;
  private redis: RedisClient | null = null;

  public constructor(private readonly env: AppEnv) {
    this.localAttempts = new LocalAttemptCounters(env.RATE_LIMIT_MAX_KEYS);
  }

  public async initialize(): Promise<void> {
    if (!this.env.ENABLE_DISTRIBUTED_RATE_LIMIT) return;
    const client = createClient({ url: this.env.REDIS_URL });
    client.on('error', () => { this.localTelemetry.redis_errors += 1; });
    try {
      await client.connect();
      this.redis = client;
      this.localTelemetry.backend = 'redis';
      this.localTelemetry.cross_instance_consistent = true;
    } catch {
      this.localTelemetry.redis_errors += 1;
      if (client.isOpen) await client.disconnect();
    }
  }

  /**
   * The budget of `limit` events per minute for one kind of counter: Redis when it is connected,
   * otherwise (or when a Redis call fails) this process's HiveCommon token bucket.
   */
  public store(kind: CounterKind, limit: number): RateLimitStore {
    const name = `${kind}:${limit}`;
    let store = this.stores.get(name);
    if (store === undefined) {
      store = { consume: async (key: string) => this.consume(kind, key, limit) };
      this.stores.set(name, store);
    }
    return store;
  }

  /** Spends one event and throws HiveCommon's 429 `rate_limited` error once the budget is spent. */
  public async enforce(kind: CounterKind, key: string, limit: number): Promise<void> {
    await enforceRateLimit(this.store(kind, limit), key);
  }

  /** Counts one event against a budget without an HTTP context; false once it is spent. */
  public async allow(kind: CounterKind, key: string, limit: number): Promise<boolean> {
    return (await this.consume(kind, key, limit)).allowed;
  }

  /**
   * The sign-in throttle on this installation's counters. `RATE_LIMIT_LOGIN_ACCOUNT_MAX` is the
   * failed sign-ins allowed for one account from one client address, and
   * `RATE_LIMIT_LOGIN_SOURCE_MAX` the failed sign-ins allowed from one client address a minute.
   */
  public signInThrottle(options: { sleep?: (milliseconds: number) => Promise<void> } = {}): SignInThrottle {
    return new SignInThrottle({
      counters: this.attemptCounters(),
      accountAddressLimit: this.env.RATE_LIMIT_LOGIN_ACCOUNT_MAX,
      addressLimit: this.env.RATE_LIMIT_LOGIN_SOURCE_MAX,
      onCheck: (refused) => {
        this.incrementTelemetry('account_checks');
        if (refused) this.incrementTelemetry('account_throttles');
      },
      ...(options.sleep === undefined ? {} : { sleep: options.sleep })
    });
  }

  /**
   * Attempt counts for the sign-in throttle: Redis when it is connected, otherwise (or when a
   * Redis call fails) this process's counters.
   */
  private attemptCounters(): AttemptCounters {
    const shared = async <T>(viaRedis: (counters: AttemptCounters) => Promise<T>, locally: () => Promise<T>): Promise<T> => {
      if (this.redis !== null) {
        try {
          return await viaRedis(createRedisAttemptCounters(this.redis));
        } catch {
          this.localTelemetry.redis_errors += 1;
          this.localTelemetry.cross_instance_consistent = false;
        }
      }
      return locally();
    };
    return {
      add: (scope, key, windowMs) => shared((redis) => redis.add(scope, key, windowMs), () => this.localAttempts.add(scope, key, windowMs)),
      remove: (scope, key) => shared((redis) => redis.remove(scope, key), () => this.localAttempts.remove(scope, key)),
      count: (scope, key) => shared((redis) => redis.count(scope, key), () => this.localAttempts.count(scope, key)),
      clear: (scope, key) => shared((redis) => redis.clear(scope, key), () => this.localAttempts.clear(scope, key))
    };
  }

  public recordProxyDecision(decision: ClientAddressDecision): void {
    const name = PROXY_DECISIONS[decision];
    this.localTelemetry.trusted_proxy_decisions[name] += 1;
    if (this.redis !== null) void this.redis.hIncrBy('chattermost:abuse:telemetry', `proxy:${name}`, 1).catch(() => { this.localTelemetry.redis_errors += 1; });
  }

  public async telemetry(): Promise<AbuseControlTelemetry> {
    if (this.redis === null) return structuredClone(this.localTelemetry);
    try {
      const values = await this.redis.hGetAll('chattermost:abuse:telemetry');
      return {
        ...this.localTelemetry,
        source_checks: Number(values.source_checks ?? 0),
        account_checks: Number(values.account_checks ?? 0),
        source_throttles: Number(values.source_throttles ?? 0),
        account_throttles: Number(values.account_throttles ?? 0),
        local_evictions: this.localTelemetry.local_evictions,
        trusted_proxy_decisions: {
          direct_untrusted: Number(values['proxy:direct_untrusted'] ?? 0),
          trusted_forwarded: Number(values['proxy:trusted_forwarded'] ?? 0),
          trusted_without_forwarding: Number(values['proxy:trusted_without_forwarding'] ?? 0),
          trusted_invalid_forwarding: Number(values['proxy:trusted_invalid_forwarding'] ?? 0)
        }
      };
    } catch {
      this.localTelemetry.redis_errors += 1;
      return structuredClone(this.localTelemetry);
    }
  }

  public async close(): Promise<void> {
    if (this.redis !== null && this.redis.isOpen) await this.redis.quit();
  }

  private async consume(kind: CounterKind, key: string, limit: number): Promise<RateLimitResult> {
    this.incrementTelemetry(`${kind}_checks`);
    const result = await this.spend(kind, key, limit);
    if (!result.allowed) this.incrementTelemetry(`${kind}_throttles`);
    return result;
  }

  private async spend(kind: CounterKind, key: string, limit: number): Promise<RateLimitResult> {
    if (this.redis !== null) {
      try {
        return await createRedisRateLimitStore({ client: this.redis, kind, limit }).consume(key);
      } catch {
        this.localTelemetry.redis_errors += 1;
        this.localTelemetry.cross_instance_consistent = false;
      }
    }
    return this.localLimiter(kind, limit).consume(key);
  }

  private localLimiter(kind: CounterKind, limit: number): RateLimiter {
    const name = `${kind}:${limit}`;
    let limiter = this.localLimiters.get(name);
    if (limiter === undefined) {
      limiter = createRateLimiter({
        limit,
        windowMs: WINDOW_MS,
        maxKeys: this.env.RATE_LIMIT_MAX_KEYS,
        // At capacity, a new key displaces the least recently used one; HiveCommon reports each.
        onEvict: () => { this.incrementTelemetry('local_evictions'); }
      });
      this.localLimiters.set(name, limiter);
    }
    return limiter;
  }

  private incrementTelemetry(name: 'account_checks' | 'account_throttles' | 'local_evictions' | 'source_checks' | 'source_throttles'): void {
    this.localTelemetry[name] += 1;
    if (this.redis !== null && name !== 'local_evictions') void this.redis.hIncrBy('chattermost:abuse:telemetry', name, 1).catch(() => { this.localTelemetry.redis_errors += 1; });
  }
}

/** Answers a refused request; `Retry-After` is already set on the context. */
export type RateLimitRespond = (c: Context<AppHonoEnv>, refusal: RateLimitRefusal) => Response | Promise<Response>;

/**
 * The per-request budget: one per method, route and client address (IPv6 clients by /64; the stricter
 * `RATE_LIMIT_LOGIN_SOURCE_MAX` budget on sign-up and password changes, 240 a minute elsewhere), then
 * the per-account helper routes call. Sign-in adds `SignInThrottle`, which counts failures only.
 * A refused request is answered by `respond` in Mattermost's shape; the per-account helpers throw
 * HiveCommon's `rate_limited` error, which the app answers the same way.
 */
export function rateLimit(env: AppEnv, abuseControl: AbuseControl, respond: RateLimitRespond): MiddlewareHandler<AppHonoEnv>[] {
  const proxies = parseTrustedProxies(env.TRUSTED_PROXIES);
  const scopeOf = (c: Context): string => routePath(c, -1) || '*';
  const loginSource = abuseControl.store('source', env.RATE_LIMIT_LOGIN_SOURCE_MAX);
  const generalSource = abuseControl.store('source', GENERAL_SOURCE_LIMIT);
  // With no trusted proxy configured, a request that carries X-Forwarded-For usually means a
  // reverse proxy is in front and was not declared: every client then shares the proxy's address
  // for budgets and the audit trail. Said once per process, naming the peer and never the header.
  let warnedUndeclaredProxy = proxies.entries.length > 0;
  return [
    hiveRateLimit({
      limiter: (c) => (CREDENTIAL_ROUTES.has(`${c.req.method} ${scopeOf(c)}`) ? loginSource : generalSource),
      trustedProxies: proxies,
      key: (c, client) => {
        if (!warnedUndeclaredProxy && c.req.header('x-forwarded-for') !== undefined) {
          warnedUndeclaredProxy = true;
          process.stderr.write(
            JSON.stringify({
              level: 'warn',
              message: 'forwarded_request_without_trusted_proxies',
              peer: client.peer ?? 'unknown',
              detail: 'A request carried X-Forwarded-For but TRUSTED_PROXIES is empty, so the header was ignored and the peer is treated as the client. If a reverse proxy is in front, set TRUSTED_PROXIES to its address or range.'
            }) + '\n'
          );
        }
        abuseControl.recordProxyDecision(client.decision);
        return `${c.req.method}:${scopeOf(c)}:${clientAddressKey(client.address)}`;
      },
      respond: (c, refusal) => respond(c as Context<AppHonoEnv>, refusal)
    }),
    async (c, next) => {
      c.set('rateLimitActor', async (action, actorId, limit) => abuseControl.enforce('account', `${action}\u0000${actorId}`, limit));
      await next();
    }
  ];
}

function emptyTelemetry(backend: 'local' | 'redis'): AbuseControlTelemetry {
  return { backend, cross_instance_consistent: backend === 'redis', source_checks: 0, account_checks: 0, source_throttles: 0, account_throttles: 0, local_evictions: 0, trusted_proxy_decisions: { direct_untrusted: 0, trusted_forwarded: 0, trusted_without_forwarding: 0, trusted_invalid_forwarding: 0 }, redis_errors: 0 };
}
