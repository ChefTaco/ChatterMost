import { createHash } from 'node:crypto';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { createRedisAttemptCounters, type RedisCounters } from '../../src/server/rate-limit.js';
import { ACCOUNT_ADDRESS_WINDOW_MS, ADDRESS_WINDOW_MS, DELAY_FREE_FAILURES, DELAY_MAX_MS, LocalAttemptCounters, SignInThrottle } from '../../src/server/sign-in-throttle.js';
import { createTestServer, type TestServer } from './helpers.js';

afterEach(() => { vi.useRealTimers(); });

const ADMIN_PASSWORD = 'AdminChangeMe123!';

function signIn(server: TestServer, loginId: string, password: string, address: string): Response | Promise<Response> {
  return server.app.request('/api/v4/users/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': address },
    body: JSON.stringify({ login_id: loginId, password })
  }, { incoming: { socket: { remoteAddress: '127.0.0.1' } } });
}

describe('sign-in throttling', () => {
  it('signs in with the correct password after any number of failures from other addresses', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const waits: number[] = [];
    const server = await createTestServer(
      { TRUSTED_PROXIES: '127.0.0.1/32', RATE_LIMIT_LOGIN_SOURCE_MAX: '20', RATE_LIMIT_LOGIN_ACCOUNT_MAX: '20' },
      { signInDelay: (milliseconds) => { waits.push(milliseconds); return Promise.resolve(); } }
    );
    // More failures for the account than any budget, each from its own address.
    for (let index = 1; index <= 30; index += 1) {
      expect((await signIn(server, 'admin', 'incorrect-password', `198.51.100.${index}`)).status).toBe(400);
    }
    waits.length = 0;
    const owner = await signIn(server, 'admin', ADMIN_PASSWORD, '203.0.113.9');
    expect(owner.status).toBe(200);
    expect(owner.headers.get('Token')).not.toBeNull();
    // The failures cost the owner a bounded wait, and the account's delay ends with the sign-in.
    expect(waits).toEqual([DELAY_MAX_MS]);
    waits.length = 0;
    expect((await signIn(server, 'admin', ADMIN_PASSWORD, '203.0.113.9')).status).toBe(200);
    expect(waits).toEqual([]);
    await server.store.close(); await server.abuseControl.close();
  }, 30_000);

  it('refuses an address after its own failures for an account, by name or by email, and nobody else', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const server = await createTestServer({ TRUSTED_PROXIES: '127.0.0.1/32', RATE_LIMIT_LOGIN_SOURCE_MAX: '50', RATE_LIMIT_LOGIN_ACCOUNT_MAX: '3' });
    const before = await server.abuseControl.telemetry();
    for (const loginId of ['admin', 'ADMIN', 'admin@example.test']) {
      expect((await signIn(server, loginId, 'incorrect-password', '198.51.100.7')).status).toBe(400);
    }
    // Even the correct password is refused from the address that kept failing.
    const refused = await signIn(server, 'admin', ADMIN_PASSWORD, '198.51.100.7');
    expect(refused.status).toBe(429);
    expect(Number(refused.headers.get('Retry-After'))).toBe(ACCOUNT_ADDRESS_WINDOW_MS / 1000);
    expect((await refused.json()) as Record<string, unknown>).toMatchObject({ id: 'api.context.rate_limit.app_error', status_code: 429 });
    const after = await server.abuseControl.telemetry();
    expect(after.account_checks - before.account_checks).toBe(4);
    expect(after.account_throttles - before.account_throttles).toBe(1);
    // The same address may still try another account, and another address may use this one.
    expect((await signIn(server, 'someone-else', 'incorrect-password', '198.51.100.7')).status).toBe(400);
    expect((await signIn(server, 'admin', ADMIN_PASSWORD, '198.51.100.8')).status).toBe(200);
    // The allowance returns when the window ends.
    vi.setSystemTime(Date.now() + ACCOUNT_ADDRESS_WINDOW_MS + 1);
    expect((await signIn(server, 'admin', ADMIN_PASSWORD, '198.51.100.7')).status).toBe(200);
    await server.store.close(); await server.abuseControl.close();
  }, 30_000);

  it('counts failed sign-ins only against the address budget', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const server = await createTestServer({ TRUSTED_PROXIES: '127.0.0.1/32', RATE_LIMIT_LOGIN_SOURCE_MAX: '3', RATE_LIMIT_LOGIN_ACCOUNT_MAX: '50' });
    for (let index = 0; index < 6; index += 1) expect((await signIn(server, 'admin', ADMIN_PASSWORD, '198.51.100.7')).status).toBe(200);
    for (let index = 0; index < 3; index += 1) expect((await signIn(server, `guess-${index}`, 'incorrect-password', '198.51.100.7')).status).toBe(400);
    const refused = await signIn(server, 'admin', ADMIN_PASSWORD, '198.51.100.7');
    expect(refused.status).toBe(429);
    expect(Number(refused.headers.get('Retry-After'))).toBe(ADDRESS_WINDOW_MS / 1000);
    expect((await signIn(server, 'admin', ADMIN_PASSWORD, '198.51.100.8')).status).toBe(200);
    vi.setSystemTime(Date.now() + ADDRESS_WINDOW_MS + 1);
    expect((await signIn(server, 'admin', ADMIN_PASSWORD, '198.51.100.7')).status).toBe(200);
    await server.store.close(); await server.abuseControl.close();
  }, 30_000);

  it('spaces out an account\'s password checks by a growing wait that never exceeds the bound', async () => {
    let now = 1_000_000;
    const waits: number[] = [];
    const throttle = new SignInThrottle({
      counters: new LocalAttemptCounters(1000, () => now),
      accountAddressLimit: 1000,
      addressLimit: 1000,
      now: () => now,
      sleep: (milliseconds) => { waits.push(milliseconds); return Promise.resolve(); }
    });
    // Twelve failures arriving together, each from its own address.
    for (let index = 0; index < 12; index += 1) await (await throttle.begin('account-a', `198.51.100.${index}`)).failed();
    expect(DELAY_FREE_FAILURES).toBe(3);
    // The first three add nothing, the fourth starts the spacing, then the gap doubles to the bound.
    expect(waits).toEqual([500, 1500, 3500, 5000, 5000, 5000, 5000, 5000]);
    expect(Math.max(...waits)).toBe(DELAY_MAX_MS);
    // Another account is not delayed.
    waits.length = 0;
    await (await throttle.begin('account-b', '198.51.100.1')).failed();
    expect(waits).toEqual([]);
    // Once the spacing has passed, the next attempt on the first account goes straight through.
    now += 2 * DELAY_MAX_MS;
    await (await throttle.begin('account-a', '203.0.113.1')).succeeded();
    expect(waits).toEqual([]);
  });

  it('spaces out a burst of attempts sent at once, before any of them has failed', async () => {
    const waits: number[] = [];
    const throttle = new SignInThrottle({
      counters: new LocalAttemptCounters(1000, () => 5_000_000),
      accountAddressLimit: 1000,
      addressLimit: 1000,
      now: () => 5_000_000,
      sleep: (milliseconds) => { waits.push(milliseconds); return Promise.resolve(); }
    });
    const attempts = await Promise.all(Array.from({ length: 10 }, (_, index) => throttle.begin('account-a', `198.51.100.${index}`)));
    expect(waits.sort((left, right) => left - right)).toEqual([500, 1500, 3500, 5000, 5000, 5000]);
    // Once they are settled, a single later attempt is not held up by them.
    await Promise.all(attempts.map((attempt) => attempt.abandoned()));
    waits.length = 0;
    await (await throttle.begin('account-b', '198.51.100.1')).succeeded();
    await (await throttle.begin('account-a', '203.0.113.1')).abandoned();
    expect(waits.filter((wait) => wait > DELAY_MAX_MS)).toEqual([]);
  });

  it('does not count an attempt that ended without a verdict on the password', async () => {
    const counters = new LocalAttemptCounters(1000);
    const throttle = new SignInThrottle({ counters, accountAddressLimit: 2, addressLimit: 2, sleep: () => Promise.resolve() });
    for (let index = 0; index < 5; index += 1) await (await throttle.begin('account-a', '198.51.100.7')).abandoned();
    expect(await counters.count('address', '198.51.100.7')).toBe(0);
    await (await throttle.begin('account-a', '198.51.100.7')).failed();
    await (await throttle.begin('account-a', '198.51.100.7')).failed();
    await expect(throttle.begin('account-a', '198.51.100.7')).rejects.toMatchObject({ code: 'rate_limited', status: 429 });
    // A refused attempt is not a failure either: it leaves the address budget as it was.
    expect(await counters.count('address', '198.51.100.7')).toBe(2);
  });
});

describe('attempt counters', () => {
  it('counts per fixed window in this process and forgets the least recently used key at capacity', async () => {
    let now = 0;
    const counters = new LocalAttemptCounters(2, () => now);
    expect(await counters.add('address', 'a', 1000)).toEqual({ count: 1, resetMs: 1000 });
    now = 400;
    expect(await counters.add('address', 'a', 1000)).toEqual({ count: 2, resetMs: 600 });
    await counters.remove('address', 'a');
    expect(await counters.count('address', 'a')).toBe(1);
    now = 1000;
    expect(await counters.count('address', 'a')).toBe(0);
    await counters.add('address', 'a', 1000);
    await counters.add('address', 'b', 1000);
    await counters.add('address', 'c', 1000);
    expect([await counters.count('address', 'a'), await counters.count('address', 'b'), await counters.count('address', 'c')]).toEqual([0, 1, 1]);
    await counters.clear('address', 'b');
    expect(await counters.count('address', 'b')).toBe(0);
  });

  it('shares counts through Redis under digest keys', async () => {
    const values = new Map<string, number>();
    const calls: string[] = [];
    const client = {
      eval: vi.fn((script: string, options: { keys: string[]; arguments: string[] }) => {
        const key = options.keys[0] ?? '';
        calls.push(key);
        if (script.includes('INCR')) {
          values.set(key, (values.get(key) ?? 0) + 1);
          return Promise.resolve([values.get(key), 42_500]);
        }
        const current = values.get(key) ?? 0;
        if (current > 1) values.set(key, current - 1);
        else values.delete(key);
        return Promise.resolve(Math.max(0, current - 1));
      }),
      get: vi.fn((key: string) => Promise.resolve(values.has(key) ? String(values.get(key)) : null)),
      del: vi.fn((key: string) => Promise.resolve(values.delete(key) ? 1 : 0))
    } as unknown as RedisCounters;
    const counters = createRedisAttemptCounters(client);
    expect(await counters.add('account', 'admin', 60_000)).toEqual({ count: 1, resetMs: 42_500 });
    expect(await counters.add('account', 'admin', 60_000)).toEqual({ count: 2, resetMs: 42_500 });
    await counters.remove('account', 'admin');
    expect(await counters.count('account', 'admin')).toBe(1);
    await counters.remove('account', 'admin');
    await counters.remove('account', 'admin');
    expect(await counters.count('account', 'admin')).toBe(0);
    await counters.add('account', 'admin', 60_000);
    await counters.clear('account', 'admin');
    expect(await counters.count('account', 'admin')).toBe(0);
    const digest = createHash('sha256').update('admin').digest('hex');
    expect(new Set(calls)).toEqual(new Set([`chattermost:sign-in:account:${digest}`]));
    const broken = { eval: vi.fn(() => Promise.resolve('OK')) } as unknown as RedisCounters;
    await expect(createRedisAttemptCounters(broken).add('account', 'admin', 60_000)).rejects.toThrow(/rate-limit script/u);
  });
});
