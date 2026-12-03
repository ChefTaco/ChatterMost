import { describe, expect, it } from 'vitest';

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
