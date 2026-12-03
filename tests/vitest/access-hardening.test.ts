import { describe, expect, it } from 'vitest';

import type { ChannelRecord } from '../../src/server/domain.js';
import { createId } from '../../src/shared/mattermost.js';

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

describe('default channels and channel names', () => {
  const NAME_TAKEN = 'store.sql_channel.save_channel.exists.app_error';

  async function defaults(server: Awaited<ReturnType<typeof createTestServer>>): Promise<{ teamId: string; townSquare: ChannelRecord; offTopic: ChannelRecord }> {
    const teamId = server.services.teams.defaultTeamIds()[0] ?? '';
    const [townSquare, offTopic] = ['town-square', 'off-topic'].map((name) => server.services.channels.getByName(teamId, name));
    if (townSquare === undefined || offTopic === undefined) throw new Error('missing default channels');
    return { teamId, townSquare, offTopic };
  }

  function strayChannel(teamId: string, creatorId: string, overrides: Partial<ChannelRecord>): ChannelRecord {
    return { id: createId(), createAt: Date.now(), updateAt: Date.now(), deleteAt: 0, teamId, type: 'P', displayName: 'Off-Topic', name: 'off-topic', header: '', purpose: '', lastPostAt: 0, totalMsgCount: 0, extraUpdateAt: 0, creatorId, agentPolicy: {}, retentionDays: null, ...overrides };
  }

  it('refuses a new channel that reuses a default name or another active name in the team', async () => {
    const server = await createTestServer();
    const adminToken = await login(server);
    const member = await inviteMember(server, adminToken, 'namemember');
    const { teamId } = await defaults(server);
    const create = (token: string, name: string, type = 'P'): Promise<Response> => sendJson(server, token, '/api/v4/channels', { team_id: teamId, name, display_name: name, type });
    for (const [token, name, type] of [[member.token, 'off-topic', 'P'], [member.token, 'Off-Topic', 'O'], [adminToken, 'town-square', 'P']] as const) {
      const refused = await create(token, name, type);
      expect([name, refused.status]).toEqual([name, 400]);
      expect((await refused.json()) as { id: string }).toMatchObject({ id: NAME_TAKEN });
    }
    const first = await create(member.token, 'project-notes', 'O');
    expect(first.status).toBe(201);
    const channel = (await first.json()) as { id: string };
    expect((await create(adminToken, 'project-notes')).status).toBe(400);
    expect((await create(adminToken, 'Project-Notes')).status).toBe(400);
    // An archived channel frees its name, except for the defaults.
    expect((await server.app.request(`/api/v4/channels/${channel.id}`, { method: 'DELETE', headers: bearer(member.token) })).status).toBe(200);
    expect((await create(adminToken, 'project-notes')).status).toBe(201);
    const { offTopic } = await defaults(server);
    expect((await server.app.request(`/api/v4/channels/${offTopic.id}`, { method: 'DELETE', headers: bearer(adminToken) })).status).toBe(200);
    expect((await create(member.token, 'off-topic')).status).toBe(400);
    // Direct conversations are not team channels and are unaffected.
    expect((await sendJson(server, adminToken, '/api/v4/channels/direct', [member.id])).status).toBe(200);
  });

  it('joins new accounts and bots to the marked defaults only, whatever else carries their names', async () => {
    const server = await createTestServer();
    const adminToken = await login(server);
    const owner = await inviteMember(server, adminToken, 'strayowner');
    const { teamId, townSquare, offTopic } = await defaults(server);
    // Data from an earlier release: a member's private channel and a second public one reuse the default names.
    const strayPrivate = strayChannel(teamId, owner.id, {});
    const strayPublic = strayChannel(teamId, owner.id, { type: 'O', name: 'town-square', displayName: 'Town Square' });
    await server.store.write((state) => { state.channels.push(strayPrivate, strayPublic); });

    expect(new Set(server.services.channels.defaultChannelIds())).toEqual(new Set([townSquare.id, offTopic.id]));
    const invite = (await (await sendJson(server, adminToken, '/admin/invites', {})).json()) as { invite: { channel_ids: string[] } };
    expect(new Set(invite.invite.channel_ids)).toEqual(new Set([townSquare.id, offTopic.id]));
    const newcomer = await inviteMember(server, adminToken, 'newcomer');
    const bot = (await (await sendJson(server, adminToken, '/admin/bots', { username: 'helperbot', display_name: 'Helper Bot' })).json()) as { user: { id: string } };
    for (const userId of [newcomer.id, bot.user.id]) {
      const joined = new Set(server.services.channels.listChannelIdsForUser(userId));
      expect(joined.has(offTopic.id)).toBe(true);
      expect(joined.has(strayPrivate.id)).toBe(false);
      expect(joined.has(strayPublic.id)).toBe(false);
    }
    // A lookup by name finds the default, and both stray channels still work by ID.
    const byName = await server.app.request(`/api/v4/teams/${teamId}/channels/name/off-topic`, { headers: bearer(adminToken) });
    expect((await byName.json()) as { id: string }).toMatchObject({ id: offTopic.id });
    expect(new Set(server.services.channels.duplicateNameChannelIds())).toEqual(new Set([townSquare.id, offTopic.id, strayPrivate.id, strayPublic.id]));
  });

  it('marks the oldest public channel of each default name when an earlier installation starts', async () => {
    const server = await createTestServer();
    const admin = server.services.users.findByUsername('admin');
    if (admin === null) throw new Error('missing admin');
    const { teamId, townSquare, offTopic } = await defaults(server);
    const olderPrivate = strayChannel(teamId, admin.id, { createAt: 1 });
    const newerPublic = strayChannel(teamId, admin.id, { type: 'O', createAt: Date.now() + 60_000 });
    await server.store.write((state) => {
      for (const channel of state.channels) delete channel.defaultChannel;
      state.channels.unshift(olderPrivate, newerPublic);
    });
    expect(server.services.channels.defaultChannelIds()).toEqual([]);
    const ensured = await server.services.channels.ensureDefaultChannels(teamId, admin.id);
    expect(ensured.map((channel) => channel.id)).toEqual([townSquare.id, offTopic.id]);
    expect(new Set(server.services.channels.defaultChannelIds())).toEqual(new Set([townSquare.id, offTopic.id]));
    // An archived default stays the default and is not recreated.
    await server.services.channels.deleteChannel(offTopic.id, admin);
    const again = await server.services.channels.ensureDefaultChannels(teamId, admin.id);
    expect(again.map((channel) => channel.id)).toEqual([townSquare.id, offTopic.id]);
    expect(server.services.channels.defaultChannelIds()).toEqual([townSquare.id]);
  });
});
