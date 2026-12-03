import { createHash } from 'node:crypto';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { clientAddressKey, createRedisRateLimitStore, parseTrustedProxies, upgradeSourceKey, WEBSOCKET_UPGRADE_SOURCE_LIMIT, type RedisEval } from '../../src/server/rate-limit.js';
import { SocketAdmission } from '../../src/server/socket-limits.js';
import { createTestServer } from './helpers.js';

afterEach(() => { vi.useRealTimers(); });

describe('abuse control on HiveCommon rate limiting', () => {
  it('budgets WebSocket handshakes per address and counts checks, throttles and evictions', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const server = await createTestServer({ RATE_LIMIT_MAX_KEYS: '100' });
    const abuse = server.abuseControl;
    const before = await abuse.telemetry();
    for (let index = 0; index < WEBSOCKET_UPGRADE_SOURCE_LIMIT; index += 1) {
      expect(await abuse.allow('source', 'UPGRADE:/api/v4/websocket:198.51.100.7', WEBSOCKET_UPGRADE_SOURCE_LIMIT)).toBe(true);
    }
    expect(await abuse.allow('source', 'UPGRADE:/api/v4/websocket:198.51.100.7', WEBSOCKET_UPGRADE_SOURCE_LIMIT)).toBe(false);
    expect(await abuse.allow('source', 'UPGRADE:/api/v4/websocket:198.51.100.8', WEBSOCKET_UPGRADE_SOURCE_LIMIT)).toBe(true);
    // Past capacity, each new key displaces the least recently used one.
    for (let index = 0; index < 100; index += 1) {
      await abuse.allow('source', `UPGRADE:/api/v4/websocket:203.0.113.${index}`, WEBSOCKET_UPGRADE_SOURCE_LIMIT);
    }
    const after = await abuse.telemetry();
    expect(after.source_checks - before.source_checks).toBe(WEBSOCKET_UPGRADE_SOURCE_LIMIT + 2 + 100);
    expect(after.source_throttles - before.source_throttles).toBe(1);
    expect(after.local_evictions - before.local_evictions).toBe(2);
    // A held key whose bucket has refilled displaces nothing, even at capacity.
    vi.setSystemTime(Date.now() + 120_000);
    await abuse.allow('source', 'UPGRADE:/api/v4/websocket:203.0.113.99', WEBSOCKET_UPGRADE_SOURCE_LIMIT);
    expect((await abuse.telemetry()).local_evictions - before.local_evictions).toBe(2);
    await server.store.close(); await abuse.close();
  });

  it('spends per-account budgets and refuses with the HiveCommon rate_limited error', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const server = await createTestServer();
    await server.abuseControl.enforce('account', 'upload\u0000user-a', 2);
    await server.abuseControl.enforce('account', 'upload\u0000user-a', 2);
    await expect(server.abuseControl.enforce('account', 'upload\u0000user-a', 2)).rejects.toMatchObject({
      code: 'rate_limited',
      status: 429,
      headers: { 'retry-after': '30' }
    });
    await server.abuseControl.enforce('account', 'upload\u0000user-b', 2);
    await server.store.close(); await server.abuseControl.close();
  });
});

describe('IPv6 clients share one budget per /64', () => {
  const peer = (remoteAddress: string) => ({ incoming: { socket: { remoteAddress } } });

  it('keys IPv4 by address and IPv6 by its /64 network', () => {
    expect(clientAddressKey('198.51.100.7')).toBe('198.51.100.7');
    expect(clientAddressKey('::ffff:198.51.100.7')).toBe('198.51.100.7');
    expect(clientAddressKey('2001:db8:1:2::7')).toBe(clientAddressKey('2001:db8:1:2:ffff:ffff:ffff:1'));
    expect(clientAddressKey('2001:db8:1:2::7')).not.toBe(clientAddressKey('2001:db8:1:3::7'));
  });

  it('spends the request budget of a /64 whichever of its addresses the client uses', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const server = await createTestServer({ TRUSTED_PROXIES: '127.0.0.1/32' });
    const from = (address: string): Response | Promise<Response> =>
      server.app.request('/favicon.svg', { headers: { 'X-Forwarded-For': address } }, peer('127.0.0.1'));
    for (let index = 0; index < 240; index += 1) expect((await from(`2001:db8:1:2::${(index + 1).toString(16)}`)).status).toBe(200);
    expect((await from('2001:db8:1:2:aaaa:bbbb:cccc:dddd')).status).toBe(429);
    // A neighbouring /64 and a directly connected IPv6 peer in a third one are other clients.
    expect((await from('2001:db8:1:3::1')).status).toBe(200);
    expect((await server.app.request('/favicon.svg', {}, peer('2001:db8:9:9::1'))).status).toBe(200);
    await server.store.close(); await server.abuseControl.close();
  });

  it('attributes WebSocket upgrades and socket ceilings to the /64', () => {
    const trusted = parseTrustedProxies('127.0.0.1/32');
    const first = upgradeSourceKey({ peer: '2001:db8:1:2::1', forwardedFor: undefined }, trusted);
    const second = upgradeSourceKey({ peer: '127.0.0.1', forwardedFor: '2001:db8:1:2:ffff::9' }, trusted);
    expect(second).toBe(first);
    expect(upgradeSourceKey({ peer: '198.51.100.7', forwardedFor: '203.0.113.1' }, trusted)).toBe('198.51.100.7');
    const admission = new SocketAdmission({ maximum: 10, maximumPerSource: 2 });
    expect(admission.admit(first, true)).not.toBeNull();
    expect(admission.admit(second, true)).not.toBeNull();
    expect(admission.admit(upgradeSourceKey({ peer: '2001:db8:1:2::3', forwardedFor: undefined }, trusted), true)).toBeNull();
    expect(admission.admit(upgradeSourceKey({ peer: '2001:db8:1:3::3', forwardedFor: undefined }, trusted), true)).not.toBeNull();
  });
});

describe('undeclared reverse proxy', () => {
  const peer = (remoteAddress: string) => ({ incoming: { socket: { remoteAddress } } });
  const warnings = async (trustedProxies: string, requests: (server: Awaited<ReturnType<typeof createTestServer>>) => Promise<void>): Promise<Record<string, unknown>[]> => {
    const server = await createTestServer({ TRUSTED_PROXIES: trustedProxies });
    const lines: string[] = [];
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => { lines.push(String(chunk)); return true; });
    try {
      await requests(server);
    } finally {
      stderr.mockRestore();
    }
    await server.store.close(); await server.abuseControl.close();
    return lines.filter((line) => line.includes('forwarded_request_without_trusted_proxies')).map((line) => JSON.parse(line) as Record<string, unknown>);
  };

  it('warns once when a forwarded request arrives and no proxy is trusted', async () => {
    const logged = await warnings('', async (server) => {
      await server.app.request('/favicon.svg', {}, peer('127.0.0.1'));
      await server.app.request('/favicon.svg', { headers: { 'X-Forwarded-For': '198.51.100.7' } }, peer('127.0.0.1'));
      await server.app.request('/favicon.svg', { headers: { 'X-Forwarded-For': '198.51.100.8' } }, peer('127.0.0.1'));
    });
    expect(logged).toHaveLength(1);
    expect(logged[0]).toMatchObject({ level: 'warn', peer: '127.0.0.1' });
    expect(JSON.stringify(logged)).not.toContain('198.51.100.7');
  });

  it('stays quiet when a proxy is trusted or nothing is forwarded', async () => {
    expect(await warnings('127.0.0.1/32', async (server) => {
      await server.app.request('/favicon.svg', { headers: { 'X-Forwarded-For': '198.51.100.7' } }, peer('127.0.0.1'));
      await server.app.request('/favicon.svg', { headers: { 'X-Forwarded-For': '198.51.100.7' } }, peer('203.0.113.9'));
    })).toEqual([]);
    expect(await warnings('', async (server) => { await server.app.request('/favicon.svg', {}, peer('203.0.113.9')); })).toEqual([]);
  });
});

describe('Redis rate-limit store', () => {
  it('counts a fixed window under a digest key and reports the wait from its TTL', async () => {
    const calls: { keys: string[]; arguments: string[] }[] = [];
    let count = 0;
    const client = {
      eval: vi.fn((_script: string, options: { keys: string[]; arguments: string[] }) => {
        calls.push(options);
        count += 1;
        return Promise.resolve([count, 42_500]);
      })
    } as unknown as RedisEval;
    const store = createRedisRateLimitStore({ client, kind: 'source', limit: 2 });
    expect(await store.consume('POST:/api/v4/users/login:198.51.100.7')).toMatchObject({ allowed: true, remaining: 1, retryAfterMs: 0 });
    expect(await store.consume('POST:/api/v4/users/login:198.51.100.7')).toMatchObject({ allowed: true, remaining: 0 });
    expect(await store.consume('POST:/api/v4/users/login:198.51.100.7')).toMatchObject({ allowed: false, remaining: 0, retryAfterMs: 42_500 });
    const digest = createHash('sha256').update('POST:/api/v4/users/login:198.51.100.7').digest('hex');
    expect(calls[0]).toEqual({ keys: [`chattermost:rate-limit:source:${digest}`], arguments: ['60000'] });
  });

  it('throws on an unexpected reply so the caller falls back to the local limiter', async () => {
    const client = { eval: vi.fn(() => Promise.resolve('OK')) } as unknown as RedisEval;
    await expect(createRedisRateLimitStore({ client, kind: 'account', limit: 5 }).consume('key')).rejects.toThrow(/rate-limit script/u);
  });
});
