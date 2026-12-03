import { describe, expect, it } from 'vitest';

import { MAX_PREFERENCE_BYTES_PER_USER } from '../../src/server/services.js';
import { bearer, createTestServer, firstChannelId, inviteMember, login, sendJson } from './helpers.js';

describe('post edit history', () => {
  it('is readable by the author and system admins, not by other channel members', async () => {
    const server = await createTestServer();
    const adminToken = await login(server);
    const author = await inviteMember(server, adminToken, 'historyauthor');
    const reader = await inviteMember(server, adminToken, 'historyreader');
    const channelId = await firstChannelId(server.app, author.token);
    const created = (await (await sendJson(server, author.token, '/api/v4/posts', { channel_id: channelId, message: 'the door code is 4411' })).json()) as { id: string };
    expect((await sendJson(server, author.token, `/api/v4/posts/${created.id}/patch`, { message: 'ask me for the door code' }, 'PUT')).status).toBe(200);

    const history = (token: string): Response | Promise<Response> => server.app.request(`/api/v4/posts/${created.id}/edit_history`, { headers: bearer(token) });
    const forReader = await history(reader.token);
    expect(forReader.status).toBe(403);
    expect(await forReader.text()).not.toContain('4411');
    // The reader still reads the current post.
    expect((await server.app.request(`/api/v4/posts/${created.id}`, { headers: bearer(reader.token) })).status).toBe(200);
    for (const token of [author.token, adminToken]) {
      const allowed = await history(token);
      expect(allowed.status).toBe(200);
      expect((await allowed.json()) as { message: string }[]).toEqual([expect.objectContaining({ message: 'the door code is 4411' })]);
    }
  });
});

describe('stored preferences', () => {
  it('caps the total size one account may store and still lets it shrink', async () => {
    const server = await createTestServer();
    const adminToken = await login(server);
    const member = await inviteMember(server, adminToken, 'prefmember');
    const save = (preferences: { category: string; name: string; value: string }[]): Promise<Response> =>
      sendJson(server, member.token, `/api/v4/users/${member.id}/preferences`, preferences.map((preference) => ({ user_id: member.id, ...preference })), 'PUT');
    const block = (name: string, size = 20_000): { category: string; name: string; value: string } => ({ category: 'bulk', name, value: 'x'.repeat(size) });

    // Ordinary client preferences are accepted.
    expect((await save([{ category: 'theme', name: '', value: JSON.stringify({ type: 'Onyx' }) }, { category: 'display_settings', name: 'use_military_time', value: 'true' }])).status).toBe(200);
    const perRequest = 40;
    const requests = Math.floor(MAX_PREFERENCE_BYTES_PER_USER / (perRequest * 20_000));
    for (let request = 0; request < requests; request += 1) {
      expect((await save(Array.from({ length: perRequest }, (_, index) => block(`${request}-${index}`)))).status).toBe(200);
    }
    const stored = (): number => server.store.read((state) => state.preferences.filter((preference) => preference.userId === member.id).reduce((total, preference) => total + Buffer.byteLength(preference.category) + Buffer.byteLength(preference.name) + Buffer.byteLength(preference.value), 0));
    const before = stored();
    expect(before).toBeLessThanOrEqual(MAX_PREFERENCE_BYTES_PER_USER);
    const refused = await save(Array.from({ length: perRequest }, (_, index) => block(`over-${index}`)));
    expect(refused.status).toBe(400);
    expect(stored()).toBe(before);
    // Replacing a value with a smaller one, and deleting, still work at the limit.
    expect((await save([block('0-0', 10)])).status).toBe(200);
    expect((await sendJson(server, member.token, `/api/v4/users/${member.id}/preferences/delete`, [{ user_id: member.id, category: 'bulk', name: '0-1' }])).status).toBe(200);
    expect(stored()).toBeLessThan(before);
    // Another account has its own allowance.
    const other = await inviteMember(server, adminToken, 'otherprefs');
    expect((await sendJson(server, other.token, `/api/v4/users/${other.id}/preferences`, [{ user_id: other.id, ...block('mine') }], 'PUT')).status).toBe(200);
  });

  it('lets an account that already holds more than the limit shrink but not grow', async () => {
    const server = await createTestServer();
    const adminToken = await login(server);
    const member = await inviteMember(server, adminToken, 'legacyprefs');
    await server.store.write((state) => {
      for (let index = 0; index < 60; index += 1) {
        state.preferences.push({ id: `legacy${index}`, userId: member.id, category: 'legacy', name: String(index), value: 'y'.repeat(20_000), createAt: 1, updateAt: 1 });
      }
    });
    const save = (value: string, name = '0'): Promise<Response> => sendJson(server, member.token, `/api/v4/users/${member.id}/preferences`, [{ user_id: member.id, category: 'legacy', name, value }], 'PUT');
    expect((await save('y'.repeat(20_000), 'new')).status).toBe(400);
    expect((await save('y'.repeat(20_000))).status).toBe(200);
    expect((await save('small')).status).toBe(200);
  });
});
