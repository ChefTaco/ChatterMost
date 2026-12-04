import { PrismaClient } from '@prisma/client';
import { describe, expect, it } from 'vitest';

import { createServerApp } from '../../src/server/app.js';
import type { PostRecord, StoreState } from '../../src/server/domain.js';
import { createEmptyState, PostgresStore } from '../../src/server/store.js';
import { loadEnv } from '../../src/server/env.js';

const postgresUrl = process.env.CHATTERMOST_POSTGRES_TEST_URL;

describe('Postgres runtime store', () => {
  it.runIf(postgresUrl !== undefined)('persists runtime state across app instances', async () => {
    if (postgresUrl === undefined) {
      throw new Error('CHATTERMOST_POSTGRES_TEST_URL is required');
    }
    const prisma = new PrismaClient({ datasources: { db: { url: postgresUrl } } });
    await prisma.$executeRawUnsafe(
      'CREATE TABLE IF NOT EXISTS "RuntimeState" ("key" TEXT PRIMARY KEY, "value" JSONB NOT NULL, "update_at" BIGINT NOT NULL)'
    );
    await prisma.$disconnect();
    await resetRuntimeState(postgresUrl);

    const env = loadEnv({
      enforceFileMode: false,
      overrides: {
        NODE_ENV: 'test',
        ENABLE_DEV_DEFAULTS: 'true',
        SERVER_URL: 'http://localhost:8065',
        ADMIN_PASSWORD: 'AdminChangeMe123!',
        COOKIE_SECRET: 'postgres-store-cookie-secret-with-enough-entropy',
        FILE_STORAGE_PATH: './data/postgres-test-files',
        PROFILE_IMAGE_STORAGE_PATH: './data/postgres-test-profile-images',
        DATABASE_URL: postgresUrl,
        STORE_BACKEND: 'postgres',
        ADMIN_USERNAME: 'pgtest',
        ADMIN_EMAIL: 'pgtest@example.test',
        HERMES_BOT_TOKEN: 'pgtest-hermes-token'
      }
    });
    const first = await createServerApp(env);
    const admin = first.services.users.findByUsername('pgtest');
    if (admin === null) {
      throw new Error('missing pgtest admin');
    }
    const channel = first.services.channels.listForUser(admin.id)[0];
    if (channel === undefined) {
      throw new Error('missing pgtest channel');
    }
    const post = await first.services.posts.createPost({
      actor: admin,
      channelId: channel.id,
      message: 'postgres persistence proof'
    });
    await first.store.close();

    const second = await createServerApp(env);
    const reloadedAdmin = second.services.users.findByUsername('pgtest');
    expect(reloadedAdmin?.id).toBe(admin.id);
    expect(
      second.services.posts
        .listChannelPosts(channel.id, admin)
        .some((candidate) => candidate.id === post.id && candidate.message === 'postgres persistence proof')
    ).toBe(true);
    await second.store.close();

    const beforePreflight = await prismaState(postgresUrl);
    const preflight = await createServerApp({
      ...env,
      PREFLIGHT_MODE: true,
      DATABASE_URL: withReadOnlyTransactions(postgresUrl)
    });
    expect((await preflight.app.request('/api/v4/system/ping')).status).toBe(200);
    expect((await preflight.app.request('/api/v4/users', { method: 'POST', body: '{}' })).status).toBe(503);
    const preflightAdmin = preflight.services.users.findByUsername('pgtest');
    if (preflightAdmin === null) throw new Error('missing preflight admin');
    await expect(preflight.services.users.patchUser(preflightAdmin.id, { nickname: 'must-not-persist' }, preflightAdmin)).rejects.toThrow(
      'Writes are disabled in preflight mode'
    );
    await preflight.store.close();
    expect(await prismaState(postgresUrl)).toBe(beforePreflight);

    const restored = await createServerApp({
      ...env, PREFLIGHT_MODE: true, HIVE_REHEARSAL: true, AUTHENTICATED_REHEARSAL: true,
      DATABASE_URL: withReadOnlyTransactions(postgresUrl)
    });
    const restoredLogin = await restored.app.request('/api/v4/users/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ login_id: 'pgtest', password: env.ADMIN_PASSWORD })
    });
    expect(restoredLogin.status).toBe(200);
    const restoredHeaders = { Authorization: `Bearer ${restoredLogin.headers.get('Token')}` };
    expect((await restored.app.request(`/api/v4/posts/${post.id}`, { headers: restoredHeaders })).status).toBe(200);
    expect((await restored.app.request('/api/v4/posts', { method: 'POST', headers: restoredHeaders, body: '{}' })).status).toBe(503);
    await restored.store.close(); await restored.abuseControl.close();
    expect(await prismaState(postgresUrl)).toBe(beforePreflight);
  });
});

describe('Postgres partial writes', () => {
  it.runIf(postgresUrl !== undefined)('stores exactly the in-memory state when writes send only the fields and rows they touch', async () => {
    if (postgresUrl === undefined) throw new Error('CHATTERMOST_POSTGRES_TEST_URL is required');
    await resetRuntimeState(postgresUrl);

    const store = new PostgresStore(postgresUrl);
    await store.initialize();
    const stored = async () => storedState(postgresUrl);
    const inMemory = () => JSON.parse(JSON.stringify(store.read((state) => state))) as unknown;

    await store.write((state) => {
      state.preferences.push({ id: 'pref1', userId: 'u1', category: 'display', name: 'theme', value: 'dark', createAt: 1, updateAt: 1 });
    });
    await store.write((state) => {
      state.auditSequence += 7;
      state.statuses.push({ user_id: 'u1', status: 'online', manual: true, last_activity_at: 5 });
    });
    await store.write((state) => {
      state.preferences = state.preferences.filter((preference) => preference.id !== 'pref1');
    });
    expect(await stored()).toEqual(inMemory());

    // A missing core row is recreated from the whole in-memory core document.
    const cleaner = new PrismaClient({ datasources: { db: { url: postgresUrl } } });
    await cleaner.$executeRawUnsafe('DELETE FROM "RuntimeState" WHERE "key" = $1', 'core');
    await cleaner.$disconnect();
    await store.write((state) => {
      state.auditSequence += 1;
    });
    expect(await stored()).toEqual(inMemory());
    await store.close();

    const reopened = new PostgresStore(postgresUrl);
    await reopened.initialize();
    expect(reopened.read((state) => state.auditSequence)).toBe(8);
    expect(reopened.read((state) => state.statuses.map((status) => status.user_id))).toEqual(['u1']);
    await reopened.close();
  });

  it.runIf(postgresUrl !== undefined)('keeps entity rows, their order and edits exactly in step with memory', async () => {
    if (postgresUrl === undefined) throw new Error('CHATTERMOST_POSTGRES_TEST_URL is required');
    await resetRuntimeState(postgresUrl);
    const store = new PostgresStore(postgresUrl, false, { legacyMirrorSeconds: 0 });
    await store.initialize();
    const inMemory = () => JSON.parse(JSON.stringify(store.read((state) => state))) as unknown;

    await store.write((state) => {
      for (let index = 0; index < 5; index += 1) state.posts.push(syntheticPost(index));
    });
    await store.write((state) => {
      const post = state.posts.find((candidate) => candidate.id === syntheticPost(2).id);
      if (post === undefined) throw new Error('missing post');
      post.message = 'edited';
      post.metadata = { ...post.metadata, has_reactions: true };
      post.fileIds.push('f'.repeat(26));
      state.reactions.push({ id: 'r'.repeat(26), userId: 'u'.repeat(26), postId: post.id, emojiName: 'smile', createAt: 1 });
    });
    // Audit-style prepend and cap.
    await store.write((state) => {
      for (let index = 0; index < 3; index += 1) {
        state.auditSequence += 1;
        state.auditLogs.unshift({ id: `audit${String(index).padStart(21, '0')}`, exportSequence: state.auditSequence, createAt: index, actorUserId: null, action: 'test', targetId: null, ip: null, metadata: {} });
        state.auditLogs = state.auditLogs.slice(0, 2);
      }
    });
    await store.write((state) => {
      state.posts = state.posts.filter((post) => post.id !== syntheticPost(0).id);
      state.posts.splice(1, 0, syntheticPost(9));
    });
    await store.write((state) => {
      state.posts.sort((left, right) => right.createAt - left.createAt);
    });
    // A writer that throws leaves both memory and the database untouched.
    const before = await storedState(postgresUrl);
    await expect(store.write((state) => {
      const post = state.posts[0];
      if (post !== undefined) post.message = 'never stored';
      state.posts.push(syntheticPost(50));
      throw new Error('writer failed');
    })).rejects.toThrow('writer failed');
    expect(await storedState(postgresUrl)).toEqual(before);
    expect(store.read((state) => state.posts.some((post) => post.message === 'never stored'))).toBe(false);

    expect(await storedState(postgresUrl)).toEqual(inMemory());
    const expected = inMemory();
    await store.close();
    const reopened = new PostgresStore(postgresUrl, false, { legacyMirrorSeconds: 0 });
    await reopened.initialize();
    expect(JSON.parse(JSON.stringify(reopened.read((state) => state)))).toEqual(expected);
    await reopened.close();
  });
});

it.runIf(postgresUrl !== undefined)('restarts with 130,000 audit rows and produces an ordered rollback mirror', async () => {
  if (postgresUrl === undefined) throw new Error('CHATTERMOST_POSTGRES_TEST_URL is required');
  await resetRuntimeState(postgresUrl);
  const initial = new PostgresStore(postgresUrl);
  await initial.initialize();
  await initial.close();
  const prisma = new PrismaClient({ datasources: { db: { url: postgresUrl } } });
  try {
    await prisma.$executeRawUnsafe(`INSERT INTO "RuntimeEntity" ("collection", "id", "ord", "value")
      SELECT 'auditLogs', 'audit-' || n, n, jsonb_build_object(
        'id', 'audit-' || n, 'exportSequence', n, 'createAt', n, 'actorUserId', NULL,
        'action', 'fixture', 'targetId', NULL, 'ip', NULL, 'metadata', '{}'::jsonb)
      FROM generate_series(1, 130000) AS n`);
    const restarted = new PostgresStore(postgresUrl);
    try {
      await restarted.initialize();
      expect(restarted.read(state => state.auditSequence)).toBe(130_000);
      expect(restarted.read(state => state.auditLogs.at(-1)?.id)).toBe('audit-130000');
    } finally { await restarted.close(); }
    const [mirror] = await prisma.$queryRawUnsafe<{ count: number; first: string; last: string }[]>(`
      SELECT jsonb_array_length("value"->'auditLogs') AS count,
        "value"->'auditLogs'->0->>'id' AS first, "value"->'auditLogs'->(-1)->>'id' AS last
      FROM "RuntimeState" WHERE "key"='default'`);
    expect(mirror).toEqual({ count: 130_000, first: 'audit-1', last: 'audit-130000' });
  } finally { await prisma.$disconnect(); }
}, 60_000);

describe('Postgres layout migration and rollback to the whole-document layout', () => {
  it.runIf(postgresUrl !== undefined)('migrates a whole-document state once, keeps it as a mirror and re-migrates after an earlier release wrote it', async () => {
    if (postgresUrl === undefined) throw new Error('CHATTERMOST_POSTGRES_TEST_URL is required');
    await resetRuntimeState(postgresUrl);
    const legacy = { ...createEmptyState(), posts: [syntheticPost(1), syntheticPost(2)], auditSequence: 3 };
    await writeLegacyDocument(postgresUrl, legacy, 1_000);

    const store = new PostgresStore(postgresUrl, false, { legacyMirrorSeconds: 0 });
    await store.initialize();
    expect(store.read((state) => state.posts.map((post) => post.id))).toEqual([syntheticPost(1).id, syntheticPost(2).id]);
    expect(await entityCount(postgresUrl, 'posts')).toBe(2);
    // Migration leaves the earlier layout's document exactly as it was.
    expect((await legacyRow(postgresUrl))?.update_at).toBe('1000');

    await store.write((state) => {
      state.posts.push(syntheticPost(3));
    });
    // Until the mirror runs the document lags; a drained stop brings it up to date.
    expect((await legacyDocument(postgresUrl)).posts).toHaveLength(2);
    await store.close();
    const mirrored = await legacyDocument(postgresUrl);
    expect(mirrored.posts.map((post) => post.id)).toEqual([1, 2, 3].map((index) => syntheticPost(index).id));
    expect(JSON.parse(JSON.stringify(mirrored))).toEqual(await storedState(postgresUrl));

    // An earlier release (rolled back to) reads and rewrites only the whole document.
    const earlier = { ...mirrored, posts: [...mirrored.posts, syntheticPost(4)] };
    await writeLegacyDocument(postgresUrl, earlier, Date.now() + 1_000);

    const upgradedAgain = new PostgresStore(postgresUrl, false, { legacyMirrorSeconds: 0 });
    await upgradedAgain.initialize();
    expect(upgradedAgain.read((state) => state.posts.map((post) => post.id))).toEqual([1, 2, 3, 4].map((index) => syntheticPost(index).id));
    expect(await entityCount(postgresUrl, 'posts')).toBe(4);
    await upgradedAgain.close();

    // A start without a new write by an earlier release keeps the rows (no re-migration).
    const again = new PostgresStore(postgresUrl, false, { legacyMirrorSeconds: 0 });
    await again.initialize();
    expect(again.read((state) => state.posts)).toHaveLength(4);
    await again.close();
  });

  it.runIf(postgresUrl !== undefined)('rewrites the mirror after a stop without a clean shutdown, even when nothing is written', async () => {
    if (postgresUrl === undefined) throw new Error('CHATTERMOST_POSTGRES_TEST_URL is required');
    await resetRuntimeState(postgresUrl);
    await writeLegacyDocument(postgresUrl, { ...createEmptyState(), posts: [syntheticPost(1)] }, 5_000);
    const crashed = new PostgresStore(postgresUrl, false, { legacyMirrorSeconds: 0 });
    await crashed.initialize();
    await crashed.write((state) => {
      state.posts.push(syntheticPost(2));
    });
    // No close(): the process died before its shutdown mirror.
    await (crashed as unknown as { prisma: PrismaClient }).prisma.$disconnect();
    expect((await legacyDocument(postgresUrl)).posts).toHaveLength(1);

    const restarted = new PostgresStore(postgresUrl, false, { legacyMirrorSeconds: 0 });
    await restarted.initialize();
    expect(restarted.read((state) => state.posts)).toHaveLength(2);
    await restarted.close();
    expect((await legacyDocument(postgresUrl)).posts.map((post) => post.id)).toEqual([syntheticPost(1).id, syntheticPost(2).id]);
  });

  it.runIf(postgresUrl !== undefined)('mirrors every write accepted before close and refuses writes after it', async () => {
    if (postgresUrl === undefined) throw new Error('CHATTERMOST_POSTGRES_TEST_URL is required');
    await resetRuntimeState(postgresUrl);
    const store = new PostgresStore(postgresUrl, false, { legacyMirrorSeconds: 0 });
    await store.initialize();
    const pending = store.write((state) => {
      state.posts.push(syntheticPost(1));
    });
    const closing = store.close();
    await expect(store.write((state) => {
      state.posts.push(syntheticPost(2));
    })).rejects.toThrow('closing');
    await pending;
    await closing;
    expect((await legacyDocument(postgresUrl)).posts.map((post) => post.id)).toEqual([syntheticPost(1).id]);
    expect(await entityCount(postgresUrl, 'posts')).toBe(1);
  });

  it.runIf(postgresUrl !== undefined)('lets concurrent starts migrate once and agree on the result', async () => {
    if (postgresUrl === undefined) throw new Error('CHATTERMOST_POSTGRES_TEST_URL is required');
    await resetRuntimeState(postgresUrl);
    await writeLegacyDocument(postgresUrl, { ...createEmptyState(), posts: Array.from({ length: 2_000 }, (_value, index) => syntheticPost(index)) }, 6_000);
    const stores = [0, 1, 2].map(() => new PostgresStore(postgresUrl, false, { legacyMirrorSeconds: 0 }));
    await Promise.all(stores.map((store) => store.initialize()));
    for (const store of stores) expect(store.read((state) => state.posts)).toHaveLength(2_000);
    expect(await entityCount(postgresUrl, 'posts')).toBe(2_000);
    const prisma = new PrismaClient({ datasources: { db: { url: postgresUrl } } });
    const migrations = await prisma.$queryRawUnsafe<{ migrated: number }[]>('SELECT ("value"->>\'migratedAt\')::bigint AS "migrated" FROM "RuntimeState" WHERE "key" = \'layout\'');
    await prisma.$disconnect();
    expect(migrations).toHaveLength(1);
    for (const store of stores) await (store as unknown as { prisma: PrismaClient }).prisma.$disconnect();
  });

  it.runIf(postgresUrl !== undefined)('rolls an interrupted migration back completely and runs it again', async () => {
    if (postgresUrl === undefined) throw new Error('CHATTERMOST_POSTGRES_TEST_URL is required');
    await resetRuntimeState(postgresUrl);
    const legacy = { ...createEmptyState(), posts: [syntheticPost(1), { ...syntheticPost(2), message: 'x'.repeat(10) }] };
    await writeLegacyDocument(postgresUrl, legacy, 2_000);
    // A trigger fails the migration's second insert, inside its transaction.
    const prisma = new PrismaClient({ datasources: { db: { url: postgresUrl } } });
    await prisma.$executeRawUnsafe('CREATE OR REPLACE FUNCTION synthetic_fail() RETURNS trigger AS $$ BEGIN IF NEW."collection" = \'posts\' AND NEW."id" = $q$' + syntheticPost(2).id + '$q$ THEN RAISE EXCEPTION \'synthetic migration failure\'; END IF; RETURN NEW; END $$ LANGUAGE plpgsql');
    await prisma.$executeRawUnsafe('CREATE TRIGGER synthetic_fail BEFORE INSERT ON "RuntimeEntity" FOR EACH ROW EXECUTE FUNCTION synthetic_fail()');
    try {
      const failing = new PostgresStore(postgresUrl, false, { legacyMirrorSeconds: 0 });
      await expect(failing.initialize()).rejects.toThrow();
      await failing.close().catch(() => undefined);
      expect(await entityCount(postgresUrl, 'posts')).toBe(0);
      const keys = await prisma.$queryRawUnsafe<{ key: string }[]>('SELECT "key" FROM "RuntimeState" ORDER BY "key"');
      expect(keys.map((row) => row.key)).toEqual(['default']);
    } finally {
      await prisma.$executeRawUnsafe('DROP TRIGGER IF EXISTS synthetic_fail ON "RuntimeEntity"');
      await prisma.$executeRawUnsafe('DROP FUNCTION IF EXISTS synthetic_fail()');
      await prisma.$disconnect();
    }
    const retried = new PostgresStore(postgresUrl, false, { legacyMirrorSeconds: 0 });
    await retried.initialize();
    expect(retried.read((state) => state.posts.map((post) => post.id))).toEqual([syntheticPost(1).id, syntheticPost(2).id]);
    expect(await entityCount(postgresUrl, 'posts')).toBe(2);
    await retried.close();
  });

  it.runIf(postgresUrl !== undefined)('reads a not yet migrated database in read-only preflight without writing', async () => {
    if (postgresUrl === undefined) throw new Error('CHATTERMOST_POSTGRES_TEST_URL is required');
    await resetRuntimeState(postgresUrl);
    await writeLegacyDocument(postgresUrl, { ...createEmptyState(), posts: [syntheticPost(7)] }, 3_000);
    const preflight = new PostgresStore(withReadOnlyTransactions(postgresUrl), true);
    await preflight.initialize();
    expect(preflight.read((state) => state.posts.map((post) => post.id))).toEqual([syntheticPost(7).id]);
    await preflight.close();
    expect(await entityCount(postgresUrl, 'posts')).toBe(0);
  });
});

describe('Postgres write cost with 100,000 posts (load test)', () => {
  it.runIf(postgresUrl !== undefined)('stores one post per write as one row, independent of the history size', async () => {
    if (postgresUrl === undefined) throw new Error('CHATTERMOST_POSTGRES_TEST_URL is required');
    await resetRuntimeState(postgresUrl);
    await writeLegacyDocument(postgresUrl, { ...createEmptyState(), posts: Array.from({ length: 100_000 }, (_value, index) => syntheticPost(index)) }, 4_000);
    const store = new PostgresStore(postgresUrl, false, { legacyMirrorSeconds: 0 });
    const migrationStarted = performance.now();
    await store.initialize();
    const migrationMs = performance.now() - migrationStarted;
    expect(await entityCount(postgresUrl, 'posts')).toBe(100_000);

    const before = { ...store.stats };
    const durations: number[] = [];
    for (let index = 0; index < 50; index += 1) {
      const started = performance.now();
      await store.write((state) => {
        state.posts.push(syntheticPost(200_000 + index));
        // Like a reply: find the root among all posts and bump it.
        const root = state.posts.find((post) => post.id === syntheticPost(index * 1_000).id);
        if (root !== undefined) root.replyCount += 1;
        state.auditSequence += 1;
      });
      durations.push(performance.now() - started);
    }
    const rows = store.stats.rowsUpserted - before.rowsUpserted;
    const bytes = store.stats.entityBytes - before.entityBytes + store.stats.coreBytes - before.coreBytes;
    durations.sort((left, right) => left - right);
    const median = durations[Math.floor(durations.length / 2)] ?? Infinity;
    // Two rows per write (the new post and the root) and a few KB, whatever the history holds.
    expect(rows).toBe(100);
    expect(bytes / 50).toBeLessThan(8_000);
    // The whole-document layout sent about 40 MB per write here; generous bound for slow CI hosts.
    expect(median).toBeLessThan(250);
    expect(store.read((state) => state.posts.length)).toBe(100_050);
    expect(migrationMs).toBeLessThan(120_000);
    await store.close();
  }, 300_000);
});

/** Everything stored, in table order, for a byte-for-byte unchanged check. */
async function prismaState(databaseUrl: string): Promise<string> {
  const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
  const state = await prisma.$queryRawUnsafe<{ key: string; value: unknown }[]>('SELECT "key", "value", "update_at"::text AS "update_at" FROM "RuntimeState" ORDER BY "key"');
  const entities = await prisma.$queryRawUnsafe<unknown[]>('SELECT "collection", "id", "ord", "value" FROM "RuntimeEntity" ORDER BY "collection", "id"');
  await prisma.$disconnect();
  return JSON.stringify({ state, entities });
}

/** The state the per-entity layout holds (core document plus rows in order). */
async function storedState(databaseUrl: string): Promise<unknown> {
  const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
  const core = await prisma.$queryRawUnsafe<{ value: Record<string, unknown> }[]>('SELECT "value" FROM "RuntimeState" WHERE "key" = $1', 'core');
  const rows = await prisma.$queryRawUnsafe<{ collection: string; value: unknown }[]>('SELECT "collection", "value" FROM "RuntimeEntity" ORDER BY "collection", "ord", "id"');
  await prisma.$disconnect();
  const state: Record<string, unknown> = { ...core[0]?.value };
  for (const collection of ['posts', 'postEditHistory', 'reactions', 'files', 'auditLogs', 'supervisionEvents']) {
    state[collection] = rows.filter((row) => row.collection === collection).map((row) => row.value);
  }
  const ordered: Record<string, unknown> = {};
  for (const key of Object.keys(createEmptyState())) ordered[key] = state[key];
  return JSON.parse(JSON.stringify(ordered)) as unknown;
}

async function resetRuntimeState(databaseUrl: string): Promise<void> {
  const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
  await prisma.$executeRawUnsafe('CREATE TABLE IF NOT EXISTS "RuntimeState" ("key" TEXT PRIMARY KEY, "value" JSONB NOT NULL, "update_at" BIGINT NOT NULL)');
  await prisma.$executeRawUnsafe('CREATE TABLE IF NOT EXISTS "RuntimeEntity" ("collection" TEXT NOT NULL, "id" TEXT NOT NULL, "ord" DOUBLE PRECISION NOT NULL, "value" JSONB NOT NULL, CONSTRAINT "RuntimeEntity_pkey" PRIMARY KEY ("collection","id"))');
  await prisma.$executeRawUnsafe('DELETE FROM "RuntimeState"');
  await prisma.$executeRawUnsafe('DELETE FROM "RuntimeEntity"');
  await prisma.$disconnect();
}

/** What an earlier release stores: the whole state as RuntimeState `default`. */
async function writeLegacyDocument(databaseUrl: string, state: StoreState, updateAt: number): Promise<void> {
  const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
  await prisma.$executeRawUnsafe('INSERT INTO "RuntimeState" ("key", "value", "update_at") VALUES ($1, $2::jsonb, $3) ON CONFLICT ("key") DO UPDATE SET "value" = EXCLUDED."value", "update_at" = EXCLUDED."update_at"', 'default', JSON.stringify(state), updateAt);
  await prisma.$disconnect();
}

async function legacyRow(databaseUrl: string): Promise<{ value: StoreState; update_at: string } | undefined> {
  const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
  const rows = await prisma.$queryRawUnsafe<{ value: StoreState; update_at: string }[]>('SELECT "value", "update_at"::text AS "update_at" FROM "RuntimeState" WHERE "key" = $1', 'default');
  await prisma.$disconnect();
  return rows[0];
}

async function legacyDocument(databaseUrl: string): Promise<StoreState> {
  const row = await legacyRow(databaseUrl);
  if (row === undefined) throw new Error('missing default document');
  return row.value;
}

async function entityCount(databaseUrl: string, collection: string): Promise<number> {
  const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
  const rows = await prisma.$queryRawUnsafe<{ count: bigint }[]>('SELECT COUNT(*) AS "count" FROM "RuntimeEntity" WHERE "collection" = $1', collection);
  await prisma.$disconnect();
  return Number(rows[0]?.count ?? 0);
}

function syntheticPost(index: number): PostRecord {
  return {
    id: `post${String(index).padStart(22, '0')}`, createAt: 1_700_000_000_000 + index, updateAt: 1_700_000_000_000 + index, editAt: 0, deleteAt: 0,
    isPinned: false, userId: 'u'.repeat(26), channelId: 'c'.repeat(26), rootId: '', originalId: '', message: `synthetic message ${String(index)} with some ordinary chat text`,
    type: '', props: {}, hashtags: '', fileIds: [], pendingPostId: '', replyCount: 0, lastReplyAt: 0,
    metadata: { embeds: [], emojis: [], files: [], has_reactions: false, mentions: [] }, lifecycleState: 'approved'
  };
}

function withReadOnlyTransactions(databaseUrl: string): string {
  const url = new URL(databaseUrl);
  url.searchParams.set('options', '-c default_transaction_read_only=on');
  return url.toString();
}
