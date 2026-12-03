import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { createServerApp, type ServerApp } from '../../src/server/app.js';
import { loadEnv, type AppEnv } from '../../src/server/env.js';

export type TestServer = ServerApp & {
  baseHeaders: HeadersInit;
};

/** The settings a test server runs with, on fresh temporary file directories. */
export async function loadTestEnv(overrides: Record<string, string | undefined> = {}): Promise<AppEnv> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'chattermost-test-'));
  return loadEnv({
    enforceFileMode: false,
    overrides: {
      NODE_ENV: 'test',
      ENABLE_DEV_DEFAULTS: 'true',
      SERVER_URL: 'http://localhost:8065',
      ADMIN_USERNAME: 'admin',
      ADMIN_PASSWORD: 'AdminChangeMe123!',
      ADMIN_EMAIL: 'admin@example.test',
      COOKIE_SECRET: 'test-cookie-secret-with-enough-entropy',
      FILE_STORAGE_PATH: path.join(root, 'files'),
      PROFILE_IMAGE_STORAGE_PATH: path.join(root, 'profile-images'),
      HERMES_BOT_TOKEN: 'test-hermes-token',
      RATE_LIMIT_LOGIN_SOURCE_MAX: '1000',
      RATE_LIMIT_LOGIN_ACCOUNT_MAX: '1000',
      ...overrides
    }
  });
}

/**
 * A server on an in-memory store. Sign-in waits are skipped unless `signInDelay` is given, so a
 * test that fails several sign-ins for one account does not sleep.
 */
export async function createTestServer(overrides: Record<string, string | undefined> = {}, options: { signInDelay?: (milliseconds: number) => Promise<void> } = {}): Promise<TestServer> {
  const env = await loadTestEnv(overrides);
  const server = await createServerApp(env, { storePath: null, signInDelay: options.signInDelay ?? (() => Promise.resolve()) });
  return { ...server, baseHeaders: { 'Content-Type': 'application/json' } };
}

export async function login(server: Pick<TestServer, 'app' | 'baseHeaders'>): Promise<string> {
  const response = await server.app.request('/api/v4/users/login', {
    method: 'POST',
    headers: server.baseHeaders,
    body: JSON.stringify({ login_id: 'admin', password: 'AdminChangeMe123!' })
  });
  const token = response.headers.get('Token');
  if (token === null) {
    throw new Error('missing token');
  }
  return token;
}

export function bearer(token: string): HeadersInit {
  return { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
}

export async function firstChannelId(app: Pick<ServerApp['app'], 'request'>, token: string): Promise<string> {
  const teamsResponse = await app.request('/api/v4/users/me/teams', { headers: bearer(token) });
  const teams = (await teamsResponse.json()) as { id: string }[];
  const team = teams[0];
  if (team === undefined) {
    throw new Error('missing team');
  }
  const channelsResponse = await app.request(`/api/v4/users/me/teams/${team.id}/channels`, {
    headers: bearer(token)
  });
  const channels = (await channelsResponse.json()) as { id: string }[];
  const channel = channels[0];
  if (channel === undefined) {
    throw new Error('missing channel');
  }
  return channel.id;
}

export async function sendJson(server: Pick<TestServer, 'app'>, token: string, path: string, body: unknown, method = 'POST'): Promise<Response> {
  return server.app.request(path, { method, headers: bearer(token), body: JSON.stringify(body) });
}

/** Enrols a member through an invite and signs them in. */
export async function inviteMember(server: Pick<TestServer, 'app' | 'baseHeaders'>, adminToken: string, username: string): Promise<{ token: string; id: string; password: string }> {
  const invite = (await (await sendJson(server, adminToken, '/admin/invites', {})).json()) as { code: string };
  const password = `${username}Password123!`;
  const signup = await server.app.request('/api/v4/users', {
    method: 'POST',
    headers: server.baseHeaders,
    body: JSON.stringify({ invite_code: invite.code, username, email: `${username}@example.test`, password })
  });
  if (signup.status !== 201) throw new Error(`sign-up failed with ${signup.status}`);
  const user = (await signup.json()) as { id: string };
  const signedIn = await server.app.request('/api/v4/users/login', {
    method: 'POST',
    headers: server.baseHeaders,
    body: JSON.stringify({ login_id: username, password })
  });
  const token = signedIn.headers.get('Token');
  if (token === null) throw new Error('missing token');
  return { token, id: user.id, password };
}
