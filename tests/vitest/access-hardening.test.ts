import { describe, expect, it, vi } from 'vitest';

import type { ChannelRecord } from '../../src/server/domain.js';
import { createId } from '../../src/shared/mattermost.js';
import { webClient } from '../../src/web/assets.js';

import { createServices, MAX_PREFERENCE_BYTES_PER_USER } from '../../src/server/services.js';
import { bearer, createTestServer, firstChannelId, inviteMember, loadTestEnv, login, sendJson } from './helpers.js';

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

describe('bot identity and reserved usernames', () => {
  it('does not bind the configured bot token to a person who holds the bot name', async () => {
    // No bot is configured yet, and (as an earlier release allowed) a person holds its name.
    const server = await createTestServer({ HERMES_BOT_TOKEN: '', HERMES_BOT_USERNAME: 'otherbot' });
    const adminToken = await login(server);
    const person = await inviteMember(server, adminToken, 'hermes');
    const configured = createServices(server.store, await loadTestEnv({ HERMES_BOT_TOKEN: 'fixture-bot-token', HERMES_BOT_USERNAME: 'hermes' }));
    expect(await configured.bots.ensureHermesBot()).toBeNull();
    expect(configured.sessions.authenticateToken('fixture-bot-token')).toBeNull();
    expect(server.store.read((state) => state.bots.some((bot) => bot.userId === person.id))).toBe(false);

    // A binding an earlier release made is removed at the next start, and the person keeps signing in.
    await server.store.write((state) => {
      state.bots.push({ id: 'legacybinding', userId: person.id, tokenHash: 'fixture-hash', displayName: 'Hermes Agent', description: '', createAt: 1, updateAt: 1 });
    });
    expect(await configured.bots.ensureHermesBot()).toBeNull();
    expect(server.store.read((state) => state.bots.some((bot) => bot.userId === person.id))).toBe(false);
    expect(server.services.auditLog.list().some((entry) => entry.action === 'bot.token_binding_removed' && entry.targetId === person.id)).toBe(true);
    expect((await server.app.request('/api/v4/users/me', { headers: bearer(person.token) })).status).toBe(200);
  });

  it('still sets up and re-binds the bot account under its configured name', async () => {
    const server = await createTestServer({ HERMES_BOT_TOKEN: 'fixture-bot-token' });
    const bot = server.services.sessions.authenticateToken('fixture-bot-token');
    expect(bot?.user).toMatchObject({ username: 'hermes', isBot: true });
    expect((await server.services.bots.ensureHermesBot())?.id).toBe(bot?.user.id);
  });

  it('reserves the bot name and the mention words for new and renamed accounts', async () => {
    const server = await createTestServer();
    const adminToken = await login(server);
    const signUp = async (username: string): Promise<number> => {
      const invite = (await (await sendJson(server, adminToken, '/admin/invites', {})).json()) as { code: string };
      const response = await server.app.request('/api/v4/users', {
        method: 'POST',
        headers: server.baseHeaders,
        body: JSON.stringify({ invite_code: invite.code, username, email: `${username}-signup@example.test`, password: 'SignUpPassword123!' })
      });
      return response.status;
    };
    for (const name of ['all', 'channel', 'here', 'system', 'hermes']) {
      expect([name, await signUp(name)]).toEqual([name, 400]);
      const created = await sendJson(server, adminToken, '/admin/users', { username: name, email: `${name}-admin@example.test`, password: 'AdminMadePassword123!' });
      expect([name, created.status]).toEqual([name, 400]);
      expect(server.services.users.findByEmail(`${name}-admin@example.test`)).toBeNull();
    }
    expect(await signUp('allison')).toBe(201);

    // Bots may not take a mention word either, when created or renamed.
    expect((await sendJson(server, adminToken, '/admin/bots', { username: 'here', display_name: 'Here Bot' })).status).toBe(400);
    const helper = (await (await sendJson(server, adminToken, '/admin/bots', { username: 'helperbot', display_name: 'Helper Bot' })).json()) as { user: { id: string } };
    expect((await sendJson(server, adminToken, `/admin/bots/${helper.user.id}`, { username: 'all', display_name: 'Helper Bot' }, 'PUT')).status).toBe(400);
    expect((await sendJson(server, adminToken, `/admin/bots/${helper.user.id}`, { username: 'helperbot', display_name: 'Helper' }, 'PUT')).status).toBe(200);
    // The configured bot keeps its name: its token can be rotated through the same route.
    expect((await sendJson(server, adminToken, '/admin/bots', { username: 'hermes', display_name: 'Hermes Agent' })).status).toBe(201);
  });

  it('keeps an existing account with a reserved name working', async () => {
    const server = await createTestServer();
    const adminToken = await login(server);
    const member = await inviteMember(server, adminToken, 'sysop');
    await server.store.write((state) => {
      const user = state.users.find((candidate) => candidate.id === member.id);
      if (user !== undefined) user.username = 'system';
    });
    const signedIn = await server.app.request('/api/v4/users/login', { method: 'POST', headers: server.baseHeaders, body: JSON.stringify({ login_id: 'system', password: member.password }) });
    expect(signedIn.status).toBe(200);
    expect((await sendJson(server, member.token, `/api/v4/users/${member.id}/patch`, { nickname: 'Sys' }, 'PUT')).status).toBe(200);
  });
});

describe('request error log', () => {
  it('names the route pattern, so a webhook secret in the path is not logged', async () => {
    const server = await createTestServer();
    const adminToken = await login(server);
    const channelId = await firstChannelId(server.app, adminToken);
    const webhook = (await (await sendJson(server, adminToken, '/api/v4/webhooks/incoming', { channel_id: channelId, label: 'Reporter' })).json()) as { id: string; secret: string };
    const lines: string[] = [];
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => { lines.push(String(chunk)); return true; });
    const createPost = vi.spyOn(server.services.posts, 'createPost').mockRejectedValue(new Error('synthetic storage failure'));
    try {
      const response = await server.app.request(`/api/v4/webhooks/incoming/${webhook.id}/${webhook.secret}`, { method: 'POST', headers: server.baseHeaders, body: JSON.stringify({ text: 'hello' }) });
      expect(response.status).toBe(500);
    } finally {
      stdout.mockRestore();
      createPost.mockRestore();
    }
    const logged = lines.filter((line) => line.includes('unhandled_request_error'));
    expect(logged).toHaveLength(1);
    expect(logged.join('')).not.toContain(webhook.secret);
    expect(logged.join('')).not.toContain(webhook.id);
    expect(JSON.parse(logged[0] ?? '{}') as Record<string, unknown>).toMatchObject({ method: 'POST', path: '/api/v4/webhooks/incoming/:id/:secret', error: 'synthetic storage failure' });
  });
});

describe('removal from a team', () => {
  it('ends the member\'s memberships of the team\'s archived channels too', async () => {
    const server = await createTestServer();
    const adminToken = await login(server);
    const member = await inviteMember(server, adminToken, 'leaver');
    const teamId = server.services.teams.defaultTeamIds()[0] ?? '';
    const created = async (name: string): Promise<{ id: string }> => (await (await sendJson(server, adminToken, '/api/v4/channels', { team_id: teamId, name, display_name: name, type: 'P' })).json()) as { id: string };
    const archived = await created('archived-plans');
    const active = await created('active-plans');
    for (const channel of [archived, active]) {
      expect((await sendJson(server, adminToken, `/api/v4/channels/${channel.id}/members`, { user_id: member.id })).status).toBe(200);
    }
    const posted = (await (await sendJson(server, adminToken, '/api/v4/posts', { channel_id: archived.id, message: 'plans before archiving' })).json()) as { id: string };
    expect((await server.app.request(`/api/v4/channels/${archived.id}`, { method: 'DELETE', headers: bearer(adminToken) })).status).toBe(200);
    // Before removal the member still reads the archived channel's post by ID.
    expect((await server.app.request(`/api/v4/posts/${posted.id}`, { headers: bearer(member.token) })).status).toBe(200);

    expect((await server.app.request(`/api/v4/teams/${teamId}/members/${member.id}`, { method: 'DELETE', headers: bearer(adminToken) })).status).toBe(200);
    const memberships = server.store.read((state) => state.channelMembers.filter((row) => row.userId === member.id).map((row) => row.channelId));
    expect(memberships).not.toContain(archived.id);
    expect(memberships).not.toContain(active.id);
    expect((await server.app.request(`/api/v4/posts/${posted.id}`, { headers: bearer(member.token) })).status).toBe(404);
    // Direct conversations are not part of the team and stay.
    expect((await sendJson(server, member.token, '/api/v4/channels/direct', [server.services.users.findByUsername('admin')?.id ?? ''])).status).toBe(200);
  });
});

describe('password changes', () => {
  it('needs the current password when a system admin changes their own, on both routes', async () => {
    const server = await createTestServer();
    const adminToken = await login(server);
    const admin = server.services.users.findByUsername('admin');
    if (admin === null) throw new Error('missing admin');
    const hashBefore = admin.passwordHash;
    const attempts: [string, string, Record<string, string>][] = [
      [`/api/v4/users/${admin.id}/password`, 'PUT', { new_password: 'TakenOverPassword123!' }],
      [`/api/v4/users/${admin.id}/password`, 'PUT', { new_password: 'TakenOverPassword123!', current_password: 'not-the-current-password' }],
      [`/admin/users/${admin.id}/reset-password`, 'POST', { new_password: 'TakenOverPassword123!' }],
      [`/admin/users/${admin.id}/reset-password`, 'POST', { new_password: 'TakenOverPassword123!', current_password: 'not-the-current-password' }]
    ];
    for (const [path, method, body] of attempts) {
      const refused = await sendJson(server, adminToken, path, body, method);
      expect([path, Object.keys(body).length, refused.status]).toEqual([path, Object.keys(body).length, 401]);
    }
    expect(server.services.users.findByUsername('admin')?.passwordHash).toBe(hashBefore);

    expect((await sendJson(server, adminToken, `/admin/users/${admin.id}/reset-password`, { new_password: 'RotatedAdminPassword123!', current_password: 'AdminChangeMe123!' })).status).toBe(200);
    expect((await sendJson(server, adminToken, `/api/v4/users/${admin.id}/password`, { new_password: 'RotatedAgainPassword123!', current_password: 'RotatedAdminPassword123!' }, 'PUT')).status).toBe(200);
    const signedIn = await server.app.request('/api/v4/users/login', { method: 'POST', headers: server.baseHeaders, body: JSON.stringify({ login_id: 'admin', password: 'RotatedAgainPassword123!' }) });
    expect(signedIn.status).toBe(200);
  }, 30_000);

  it('still lets a system admin reset another account without a current password', async () => {
    const server = await createTestServer();
    const adminToken = await login(server);
    const member = await inviteMember(server, adminToken, 'resetme');
    expect((await sendJson(server, adminToken, `/admin/users/${member.id}/reset-password`, { new_password: 'ResetByAdminPassword123!' })).status).toBe(200);
    expect((await sendJson(server, adminToken, `/api/v4/users/${member.id}/password`, { new_password: 'ResetAgainPassword123!' }, 'PUT')).status).toBe(200);
    const signedIn = await server.app.request('/api/v4/users/login', { method: 'POST', headers: server.baseHeaders, body: JSON.stringify({ login_id: 'resetme', password: 'ResetAgainPassword123!' }) });
    expect(signedIn.status).toBe(200);
  }, 30_000);
});

describe('stored controls', () => {
  const upload = (server: Awaited<ReturnType<typeof createTestServer>>, token: string, channelId: string): Response | Promise<Response> => {
    const form = new FormData();
    form.set('channel_id', channelId);
    form.set('files', new File(['hello'], 'note.txt', { type: 'text/plain' }));
    return server.app.request('/api/v4/files', { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: form });
  };

  it('refuses uploads while the File upload switch is off, for members, admins and bots', async () => {
    const server = await createTestServer({ HERMES_BOT_TOKEN: 'fixture-bot-token' });
    const adminToken = await login(server);
    const member = await inviteMember(server, adminToken, 'uploader');
    const channelId = await firstChannelId(server.app, adminToken);
    // The stored default allows uploads, as before.
    expect(server.services.privacy.get().enableFileAttachments).toBe(true);
    const stored = await upload(server, member.token, channelId);
    expect(stored.status).toBe(201);
    const fileId = ((await stored.json()) as { file_infos: { id: string }[] }).file_infos[0]?.id ?? '';

    expect((await sendJson(server, adminToken, '/api/v4/config/patch', { PrivacySettings: { EnableFileAttachments: false } }, 'PUT')).status).toBe(200);
    for (const token of [member.token, adminToken, 'fixture-bot-token']) {
      const refused = await upload(server, token, channelId);
      expect(refused.status).toBe(501);
      expect((await refused.json()) as { id: string }).toMatchObject({ id: 'api.file.attachments.disabled.app_error' });
    }
    // Files stored earlier stay readable and can still be attached.
    expect((await server.app.request(`/api/v4/files/${fileId}`, { headers: bearer(member.token) })).status).toBe(200);
    expect((await sendJson(server, member.token, '/api/v4/posts', { channel_id: channelId, message: 'earlier file', file_ids: [fileId] })).status).toBe(201);

    expect((await sendJson(server, adminToken, '/api/v4/config/patch', { PrivacySettings: { EnableFileAttachments: true } }, 'PUT')).status).toBe(200);
    expect((await upload(server, 'fixture-bot-token', channelId)).status).toBe(201);
  });

  it('leaves a bot working whatever its agent registry notes say, and labels them as not enforced', async () => {
    const server = await createTestServer({ HERMES_BOT_TOKEN: 'fixture-bot-token' });
    const adminToken = await login(server);
    const channelId = await firstChannelId(server.app, adminToken);
    const saved = await sendJson(server, adminToken, '/api/v4/agents', { name: 'Hermes Agent', username: 'hermes', verified: true, permissions: { post: false, files: false, webhooks: false }, userAllowlists: { users: [] } });
    expect(saved.status).toBe(200);
    expect((await sendJson(server, 'fixture-bot-token', '/api/v4/posts', { channel_id: channelId, message: 'still working' })).status).toBe(201);
    expect((await upload(server, 'fixture-bot-token', channelId)).status).toBe(201);
    for (const label of ['Can post messages', 'Can attach files', 'Can use webhooks', 'Allowed users', 'No-memory channels']) {
      expect(webClient).toContain(`${label} (note, not enforced)`);
    }
    expect(webClient).toContain('ChatterMost stores them and does not enforce them');
  });
});

describe('audit trail', () => {
  const from = (remoteAddress: string): { incoming: { socket: { remoteAddress: string } } } => ({ incoming: { socket: { remoteAddress } } });

  it('records the client address of the request and not the name a failed sign-in tried', async () => {
    const server = await createTestServer({ TRUSTED_PROXIES: '127.0.0.1/32' });
    const tried = 'typed-a-secret-into-the-name-field';
    const failed = await server.app.request('/api/v4/users/login', { method: 'POST', headers: server.baseHeaders, body: JSON.stringify({ login_id: tried, password: 'incorrect-password' }) }, from('203.0.113.9'));
    expect(failed.status).toBe(400);
    const wrongPassword = await server.app.request('/api/v4/users/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.20, 2001:db8:1:2::7' },
      body: JSON.stringify({ login_id: 'admin', password: 'incorrect-password' })
    }, from('127.0.0.1'));
    expect(wrongPassword.status).toBe(400);
    const signedIn = await server.app.request('/api/v4/users/login', { method: 'POST', headers: server.baseHeaders, body: JSON.stringify({ login_id: 'admin', password: 'AdminChangeMe123!' }) }, from('203.0.113.10'));
    const token = signedIn.headers.get('Token') ?? '';
    const channelId = await firstChannelId(server.app, token);
    expect((await server.app.request('/api/v4/posts', { method: 'POST', headers: bearer(token), body: JSON.stringify({ channel_id: channelId, message: 'hello' }) }, from('203.0.113.11'))).status).toBe(201);

    const entries = server.services.auditLog.list();
    const failures = entries.filter((entry) => entry.action === 'login.failure');
    expect(failures.map((entry) => ({ ip: entry.ip, metadata: entry.metadata }))).toEqual([
      { ip: '2001:db8:1:2::7', metadata: { reason: 'bad_password' } },
      { ip: '203.0.113.9', metadata: { reason: 'not_found_or_disabled' } }
    ]);
    expect(JSON.stringify(entries)).not.toContain(tried);
    expect(entries.find((entry) => entry.action === 'login.success')?.ip).toBe('203.0.113.10');
    expect(entries.find((entry) => entry.action === 'post.created')?.ip).toBe('203.0.113.11');
    // Entries written at startup, outside any request, have no address.
    expect(entries.find((entry) => entry.action === 'user.created')?.ip).toBeNull();
  });

  it('keeps the address of the request that queued an audit event, whichever request publishes it', async () => {
    const server = await createTestServer();
    const adminToken = await login(server);
    const created = await server.app.request('/admin/bots', { method: 'POST', headers: bearer(adminToken), body: JSON.stringify({ username: 'auditbot', display_name: 'Audit Bot' }) }, from('203.0.113.30'));
    expect(created.status).toBe(201);
    await server.app.request('/api/v4/users/me', { headers: bearer(adminToken) }, from('203.0.113.31'));
    await server.services.auditLog.publishPending();
    const provisioned = server.services.auditLog.list().filter((entry) => entry.action === 'bot.provisioned');
    expect(provisioned.map((entry) => entry.ip)).toEqual(['203.0.113.30']);
  });
});
