import { describe, expect, it } from 'vitest';

import type { StoreState } from '../../src/server/domain.js';
import { mentionNames, mentionedMemberIds, withPostReadState } from '../../src/server/services.js';
import { chatBrowserResponseSchema } from '../../src/shared/browser-chat.js';
import type { MattermostChannel, MattermostChannelMember } from '../../src/shared/mattermost.js';
import { bearer, createTestServer, login, type TestServer } from './helpers.js';

async function invitedUser(server: TestServer, adminToken: string, username: string): Promise<{ token: string; userId: string }> {
  const invite = (await (
    await server.app.request('/admin/invites', {
      method: 'POST',
      headers: bearer(adminToken),
      body: JSON.stringify({ max_uses: 1, expires_in_hours: 12 })
    })
  ).json()) as { code: string };
  const password = `${username}Password123!`;
  const signup = await server.app.request('/api/v4/users', {
    method: 'POST',
    headers: server.baseHeaders,
    body: JSON.stringify({ invite_code: invite.code, username, email: `${username}@example.test`, password })
  });
  expect(signup.status).toBe(201);
  const user = (await signup.json()) as { id: string };
  const signedIn = await server.app.request('/api/v4/users/login', {
    method: 'POST',
    headers: server.baseHeaders,
    body: JSON.stringify({ login_id: username, password })
  });
  const token = signedIn.headers.get('Token');
  if (token === null) throw new Error('missing token');
  return { token, userId: user.id };
}

async function call<T>(server: TestServer, token: string, path: string, method = 'GET', body?: unknown): Promise<T> {
  const response = await server.app.request('/api/v4' + path, {
    method,
    headers: bearer(token),
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  expect(response.ok, method + ' ' + path).toBe(true);
  return (await response.json()) as T;
}

describe('per-member unread and mention counts', () => {
  it('advertises the read state in the client config browser clients gate badges on', async () => {
    const server = await createTestServer();
    try {
      const response = await server.app.request('/api/v4/config/client?format=old');
      expect(response.status).toBe(200);
      expect(chatBrowserResponseSchema('/config/client?format=old').parse(await response.json())).toMatchObject({ ChannelReadState: 'mentions-v1' });
      // An older server sends no ChannelReadState and still satisfies the contract.
      expect(chatBrowserResponseSchema('/config/client').parse({ Version: '9.0.0' })).toEqual({ Version: '9.0.0' });
    } finally {
      await server.store.close();
    }
  });

  it('counts unread messages and mentions per member, clears them on view and serves them through the browser contract', async () => {
    const server = await createTestServer();
    try {
      const adminToken = await login(server);
      const alice = await invitedUser(server, adminToken, 'alice');
      const bob = await invitedUser(server, adminToken, 'bob');
      const [team] = await call<{ id: string }[]>(server, adminToken, '/users/me/teams');
      if (team === undefined) throw new Error('missing team');
      const channel = await call<MattermostChannel>(server, adminToken, '/channels', 'POST', {
        team_id: team.id,
        name: 'unread-counts',
        display_name: 'Unread counts',
        type: 'O'
      });
      for (const user of [alice, bob]) await call(server, adminToken, `/channels/${channel.id}/members`, 'POST', { user_id: user.userId });
      const readState = async (token: string) => {
        const path = `/users/me/teams/${team.id}/channels/members`;
        const members = chatBrowserResponseSchema(path).parse(await call(server, token, path)) as MattermostChannelMember[];
        const channels = await call<MattermostChannel[]>(server, token, `/users/me/teams/${team.id}/channels`);
        const total = channels.find((value) => value.id === channel.id)?.total_msg_count ?? -1;
        const member = members.find((value) => value.channel_id === channel.id);
        if (member === undefined) throw new Error('missing member');
        return { unread: total - member.msg_count, mentions: member.mention_count };
      };
      // Each member starts with nothing left to read.
      for (const user of [alice, bob]) await call(server, user.token, `/channels/members/${user.userId}/view`, 'POST', { channel_id: channel.id });

      await call(server, adminToken, '/posts', 'POST', { channel_id: channel.id, message: 'Deploy at noon, @Alice.' });
      await call(server, adminToken, '/posts', 'POST', { channel_id: channel.id, message: 'Heads up @channel' });
      await call(server, adminToken, '/posts', 'POST', { channel_id: channel.id, message: 'No mention here' });

      expect(await readState(alice.token)).toEqual({ unread: 3, mentions: 2 });
      expect(await readState(bob.token)).toEqual({ unread: 3, mentions: 1 });
      // The author has read the channel up to their own posts.
      expect(await readState(adminToken)).toEqual({ unread: 0, mentions: 0 });

      // Viewing clears both counts for that member only.
      await call(server, alice.token, `/channels/members/${alice.userId}/view`, 'POST', { channel_id: channel.id });
      expect(await readState(alice.token)).toEqual({ unread: 0, mentions: 0 });
      expect(await readState(bob.token)).toEqual({ unread: 3, mentions: 1 });

      // A member who ignores channel-wide mentions still counts the message, not the mention.
      await call(server, bob.token, `/channels/${channel.id}/members/me/notify_props`, 'PUT', { ignore_channel_mentions: 'on' });
      await call(server, alice.token, '/posts', 'POST', { channel_id: channel.id, message: '@all please review' });
      expect(await readState(bob.token)).toEqual({ unread: 4, mentions: 1 });
      expect(await readState(alice.token)).toEqual({ unread: 0, mentions: 0 });
      expect(await readState(adminToken)).toEqual({ unread: 1, mentions: 1 });
    } finally {
      await server.store.close();
    }
  });

  it('treats every direct message as a mention and announces mentioned member IDs on the posted event', async () => {
    const server = await createTestServer();
    try {
      const adminToken = await login(server);
      const alice = await invitedUser(server, adminToken, 'alice');
      const admin = await call<{ id: string }>(server, adminToken, '/users/me');
      const direct = await call<MattermostChannel>(server, adminToken, '/channels/direct', 'POST', [admin.id, alice.userId]);
      const frames: string[] = [];
      const connection = server.services.hub.attach({ send: (payload) => frames.push(payload) }, alice.userId);
      try {
        await call(server, adminToken, '/posts', 'POST', { channel_id: direct.id, message: 'Quick question' });
      } finally {
        server.services.hub.detach(connection.id);
      }
      const posted = frames.map((frame) => JSON.parse(frame) as { event: string; data: Record<string, unknown> }).find((frame) => frame.event === 'posted');
      expect(posted?.data.mentions).toBe(JSON.stringify([alice.userId]));

      const members = await call<MattermostChannelMember[]>(server, alice.token, `/users/me/teams/${(await call<{ id: string }[]>(server, alice.token, '/users/me/teams'))[0]?.id ?? ''}/channels/members`);
      expect(members.find((member) => member.channel_id === direct.id)).toMatchObject({ mention_count: 1 });
    } finally {
      await server.store.close();
    }
  });

  it('does not count a held post as unread or a mention for members who cannot see it, until it is approved', async () => {
    const server = await createTestServer();
    try {
      const adminToken = await login(server);
      const alice = await invitedUser(server, adminToken, 'alice');
      const [team] = await call<{ id: string }[]>(server, adminToken, '/users/me/teams');
      const channel = await call<MattermostChannel>(server, adminToken, '/channels', 'POST', { team_id: team?.id, name: 'held-mentions', display_name: 'Held mentions', type: 'O' });
      await call(server, adminToken, `/channels/${channel.id}/members`, 'POST', { user_id: alice.userId });
      const admin = await call<{ id: string }>(server, adminToken, '/users/me');
      await server.services.supervision.updatePolicy({ mode: 'post_moderation', blockedTerms: ['forbidden'] }, server.services.users.getById(admin.id));
      const frames: string[] = [];
      const connection = server.services.hub.attach({ send: (payload) => frames.push(payload) }, alice.userId);
      try {
        await call(server, adminToken, '/posts', 'POST', { channel_id: channel.id, message: '@alice forbidden words' });
      } finally {
        server.services.hub.detach(connection.id);
      }
      const aliceState = async () => {
        const members = await call<MattermostChannelMember[]>(server, alice.token, `/users/me/teams/${team?.id ?? ''}/channels/members`);
        const channels = await call<MattermostChannel[]>(server, alice.token, `/users/me/teams/${team?.id ?? ''}/channels`);
        const member = members.find((value) => value.channel_id === channel.id);
        const total = channels.find((value) => value.id === channel.id)?.total_msg_count ?? -1;
        return { unread: total - (member?.msg_count ?? 0), mentions: member?.mention_count ?? -1 };
      };
      await call(server, alice.token, `/channels/members/${alice.userId}/view`, 'POST', { channel_id: channel.id });
      const before = await aliceState();
      frames.length = 0;
      const held = await call<{ id: string }>(server, adminToken, '/posts', 'POST', { channel_id: channel.id, message: '@alice more forbidden words' });
      expect(await aliceState()).toEqual(before);
      expect(before.mentions).toBe(0);
      expect(frames.some((frame) => frame.includes('"mentions"'))).toBe(false);
      await server.services.supervision.moderate(held.id, 'approved', server.services.users.getById(admin.id));
      expect(await aliceState()).toEqual({ unread: before.unread + 1, mentions: 0 });
    } finally {
      await server.store.close();
    }
  });

  it('ignores mentions in code, lets a webhook post mention its owner and copies only changed memberships', () => {
    expect([...mentionNames('ping @Alice. but not `@bob` or\n```\n@carol\n```\n~~~\n@dave\n~~~')]).toEqual(['alice.', 'alice']);
    const member = (userId: string, channelId = 'c1', notifyProps: Record<string, string> = {}) => ({ id: userId + channelId, channelId, userId, roles: '', lastViewedAt: 0, msgCount: 0, mentionCount: 0, notifyProps, lastUpdateAt: 0, schemeUser: true, schemeAdmin: false });
    const user = (id: string, deleteAt = 0) => ({ id, username: id, deleteAt });
    const state = {
      users: [user('owner'), user('alice'), user('gone', 1)],
      channelMembers: [member('owner'), member('alice'), member('gone'), member('quiet', 'c1', { ignore_channel_mentions: 'on' }), member('alice', 'c2')]
    } as unknown as StoreState;
    const channel = { id: 'c1', type: 'O' as const, totalMsgCount: 7 };
    expect(mentionedMemberIds(state, channel, { userId: 'owner', message: '@owner @alice @gone', props: {} })).toEqual(['alice']);
    expect(mentionedMemberIds(state, channel, { userId: 'owner', message: '@owner @alice', props: { from_webhook: 'true' } })).toEqual(['owner', 'alice']);
    expect(mentionedMemberIds(state, channel, { userId: 'owner', message: '@here', props: {} })).toEqual(['alice', 'gone']);
    expect(mentionedMemberIds(state, channel, { userId: 'owner', message: 'no mentions', props: {} })).toEqual([]);
    expect(mentionedMemberIds(state, { id: 'c1', type: 'D' }, { userId: 'owner', message: '`@x`', props: {} })).toEqual(['alice', 'gone', 'quiet']);

    const next = withPostReadState(state.channelMembers, channel, { userId: 'owner', props: {} }, ['alice'], 99);
    expect(next?.[0]).toMatchObject({ userId: 'owner', msgCount: 7, mentionCount: 0, lastViewedAt: 99 });
    expect(next?.[1]).toMatchObject({ userId: 'alice', mentionCount: 1 });
    // Unchanged rows (other members, other channels) are shared; the original rows are never mutated.
    expect(next?.[2]).toBe(state.channelMembers[2]);
    expect(next?.[4]).toBe(state.channelMembers[4]);
    expect(state.channelMembers[1]?.mentionCount).toBe(0);
    // A webhook post that mentions nobody changes nothing.
    expect(withPostReadState(state.channelMembers, channel, { userId: 'owner', props: { from_webhook: 'true' } }, [], 99)).toBeUndefined();
  });
});
