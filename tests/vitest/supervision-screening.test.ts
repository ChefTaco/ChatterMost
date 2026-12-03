import { describe, expect, it } from 'vitest';

import { supervisionText } from '../../src/server/services.js';
import { bearer, createTestServer, firstChannelId, inviteMember, login, sendJson, type TestServer } from './helpers.js';

const TERM = 'forbiddenword';

async function supervised(mode: 'audit_only' | 'pre_moderation' | 'post_moderation' = 'pre_moderation'): Promise<{ server: TestServer; adminToken: string; member: { token: string; id: string }; reader: { token: string; id: string }; channelId: string }> {
  const server = await createTestServer({ HERMES_BOT_TOKEN: 'fixture-bot-token' });
  const adminToken = await login(server);
  const member = await inviteMember(server, adminToken, 'screenedmember');
  const reader = await inviteMember(server, adminToken, 'screenedreader');
  const channelId = await firstChannelId(server.app, member.token);
  expect((await sendJson(server, adminToken, '/admin/supervision/policy', { mode, blockedTerms: [TERM] }, 'PUT')).status).toBe(200);
  return { server, adminToken, member, reader, channelId };
}

async function createdState(server: TestServer, token: string, body: Record<string, unknown>): Promise<{ id: string; state: string }> {
  const response = await sendJson(server, token, '/api/v4/posts', body);
  expect(response.status).toBe(201);
  const post = (await response.json()) as { id: string };
  return { id: post.id, state: server.services.posts.getPost(post.id).lifecycleState };
}

describe('supervision screening', () => {
  it('compares text after compatibility normalisation and without invisible characters', () => {
    expect(supervisionText('For\u200bbid\u200dden\u00adWord\ufeff')).toBe(TERM);
    expect(supervisionText('ｆｏｒｂｉｄｄｅｎｗｏｒｄ')).toBe(TERM);
    expect(supervisionText('for\u2060bidden\u202eword')).toBe(TERM);
    expect(supervisionText('Plain Text')).toBe('plain text');
  });

  it('holds a post whose blocked term is hidden behind invisible or full-width characters', async () => {
    const { server, member, reader, channelId } = await supervised();
    for (const message of ['a for\u200bbidden\u200dword b', 'ｆｏｒｂｉｄｄｅｎｗｏｒｄ', 'FORBIDDEN\u00adWORD', `plain ${TERM}`]) {
      const post = await createdState(server, member.token, { channel_id: channelId, message });
      expect([message, post.state]).toEqual([message, 'submitted']);
      expect((await server.app.request(`/api/v4/posts/${post.id}`, { headers: bearer(reader.token) })).status).toBe(404);
    }
    expect((await createdState(server, member.token, { channel_id: channelId, message: 'forbidden words are fine apart' })).state).toBe('approved');
  });

  it('screens the props and attached file names a client would show, not only the message', async () => {
    const { server, adminToken, member, channelId } = await supervised();
    const inProps: Record<string, unknown>[] = [
      { attachments: [{ text: `see ${TERM}` }] },
      { attachments: [{ fields: [{ title: 'Note', value: 'FORBIDDEN\u200bWORD' }] }] },
      { card: { nested: { deep: [TERM] } } }
    ];
    for (const props of inProps) {
      expect([JSON.stringify(props), (await createdState(server, member.token, { channel_id: channelId, message: 'harmless', props })).state]).toEqual([JSON.stringify(props), 'submitted']);
    }
    expect((await createdState(server, member.token, { channel_id: channelId, message: 'harmless', props: { attachments: [{ text: 'harmless too' }] } })).state).toBe('approved');

    const form = new FormData();
    form.set('channel_id', channelId);
    form.set('files', new File(['hello'], `${TERM}.txt`, { type: 'text/plain' }));
    const uploaded = await server.app.request('/api/v4/files', { method: 'POST', headers: { Authorization: `Bearer ${member.token}` }, body: form });
    const fileId = ((await uploaded.json()) as { file_infos: { id: string }[] }).file_infos[0]?.id ?? '';
    expect((await createdState(server, member.token, { channel_id: channelId, message: 'see attachment', file_ids: [fileId] })).state).toBe('submitted');

    // A webhook's display-name override is caller text and is screened; its label is the admin's own.
    const webhook = (await (await sendJson(server, adminToken, '/api/v4/webhooks/incoming', { channel_id: channelId, label: `${TERM} reporter` })).json()) as { id: string; secret: string };
    const deliver = async (body: Record<string, string>): Promise<string> => {
      const response = await server.app.request(`/api/v4/webhooks/incoming/${webhook.id}/${webhook.secret}`, { method: 'POST', headers: server.baseHeaders, body: JSON.stringify(body) });
      expect(response.status).toBe(200);
      return server.services.posts.getPost(((await response.json()) as { id: string }).id).lifecycleState;
    };
    expect(await deliver({ text: 'build finished' })).toBe('approved');
    expect(await deliver({ text: 'build finished', username: 'ForbiddenWord Reporter' })).toBe('submitted');
  });

  it('holds an approved post when an edit adds a blocked term in disguise', async () => {
    const { server, member, reader, channelId } = await supervised();
    const post = await createdState(server, member.token, { channel_id: channelId, message: 'harmless' });
    expect(post.state).toBe('approved');
    expect((await sendJson(server, member.token, `/api/v4/posts/${post.id}/patch`, { message: 'now for\u200bbiddenword' }, 'PUT')).status).toBe(200);
    expect(server.services.posts.getPost(post.id).lifecycleState).toBe('submitted');
    expect((await server.app.request(`/api/v4/posts/${post.id}`, { headers: bearer(reader.token) })).status).toBe(404);
  });

  it('refuses a blocked term in a channel name, header or purpose while posts are held', async () => {
    const { server, adminToken, member, channelId } = await supervised();
    const teamId = server.services.teams.defaultTeamIds()[0] ?? '';
    for (const patch of [{ header: `about ${TERM}` }, { purpose: 'FORBIDDEN\u200bWORD' }]) {
      expect((await sendJson(server, member.token, `/api/v4/channels/${channelId}/patch`, patch, 'PUT')).status).toBe(400);
    }
    expect((await sendJson(server, adminToken, `/api/v4/channels/${channelId}/patch`, { display_name: `The ${TERM}` }, 'PUT')).status).toBe(400);
    expect((await sendJson(server, member.token, '/api/v4/channels', { team_id: teamId, name: 'side-room', display_name: 'Side room', type: 'P', purpose: TERM })).status).toBe(400);
    expect(server.services.channels.getChannel(channelId)).toMatchObject({ header: '', purpose: '' });
    expect((await sendJson(server, member.token, `/api/v4/channels/${channelId}/patch`, { header: 'welcome', purpose: 'general talk' }, 'PUT')).status).toBe(200);

    // Audit-only mode holds nothing, for channel text as for posts.
    expect((await sendJson(server, adminToken, '/admin/supervision/policy', { mode: 'audit_only' }, 'PUT')).status).toBe(200);
    expect((await sendJson(server, member.token, `/api/v4/channels/${channelId}/patch`, { header: `about ${TERM}` }, 'PUT')).status).toBe(200);
  });

  it('quarantines disguised terms in post-moderation and holds nothing in audit-only mode', async () => {
    const quarantining = await supervised('post_moderation');
    expect((await createdState(quarantining.server, quarantining.member.token, { channel_id: quarantining.channelId, message: 'harmless', props: { attachments: [{ text: TERM }] } })).state).toBe('quarantined');
    const auditing = await supervised('audit_only');
    expect((await createdState(auditing.server, auditing.member.token, { channel_id: auditing.channelId, message: TERM })).state).toBe('approved');
  });
});

describe('holding every bot post (opt-in)', () => {
  it('is off by default: pre-moderation holds a bot post only for a blocked term', async () => {
    const { server, channelId } = await supervised();
    expect(server.services.supervision.getPolicy().agentRestrictions).toEqual({});
    expect((await createdState(server, 'fixture-bot-token', { channel_id: channelId, message: 'a normal reply' })).state).toBe('approved');
    expect((await createdState(server, 'fixture-bot-token', { channel_id: channelId, message: TERM })).state).toBe('submitted');
  });

  it('holds every bot post for approval once switched on, and only in pre-moderation', async () => {
    const { server, adminToken, member, reader, channelId } = await supervised();
    const switched = await sendJson(server, adminToken, '/admin/supervision/policy', { agentRestrictions: { hold_all_posts: true } }, 'PUT');
    expect(switched.status).toBe(200);
    expect((await switched.json()) as Record<string, unknown>).toMatchObject({ mode: 'pre_moderation', blockedTerms: [TERM], agentRestrictions: { hold_all_posts: true } });

    const held = await createdState(server, 'fixture-bot-token', { channel_id: channelId, message: 'a normal reply' });
    expect(held.state).toBe('submitted');
    expect((await server.app.request(`/api/v4/posts/${held.id}`, { headers: bearer(reader.token) })).status).toBe(404);
    expect((await createdState(server, member.token, { channel_id: channelId, message: 'a person is not held' })).state).toBe('approved');
    expect((await server.app.request(`/admin/supervision/posts/${held.id}/approved`, { method: 'POST', headers: bearer(adminToken) })).status).toBe(200);
    expect((await server.app.request(`/api/v4/posts/${held.id}`, { headers: bearer(reader.token) })).status).toBe(200);

    expect((await sendJson(server, adminToken, '/admin/supervision/policy', { mode: 'audit_only' }, 'PUT')).status).toBe(200);
    expect((await createdState(server, 'fixture-bot-token', { channel_id: channelId, message: 'audit only' })).state).toBe('approved');
    expect((await sendJson(server, adminToken, '/admin/supervision/policy', { mode: 'pre_moderation', agentRestrictions: { hold_all_posts: false } }, 'PUT')).status).toBe(200);
    expect((await createdState(server, 'fixture-bot-token', { channel_id: channelId, message: 'switched off again' })).state).toBe('approved');
  });
});
