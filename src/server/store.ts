import { mkdir, open, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';

import { PrismaClient } from '@prisma/client';
import { validatedHiveAdminAccountReceipts } from './hive-admin-accounts.js';

import { createId, nowMs } from '../shared/mattermost.js';
import type { AuditLogRecord, MetricsRecord, StoreState } from './domain.js';
import { createDraft, ENTITY_COLLECTIONS, isEntityCollection, markCommitted, type EntityChange, type EntityCollection } from './store-draft.js';

export { createDraft } from './store-draft.js';

type MetricName = keyof MetricsRecord;
const metricNames = ['httpRequests', 'errors', 'websocketConnections', 'messagesPosted', 'reactionsAdded', 'filesUploaded', 'moderationActions', 'hermesBotMessages'] as const satisfies readonly MetricName[];

function emptyMetrics(): StoreState['metrics'] {
  return {
    httpRequests: 0,
    errors: 0,
    websocketConnections: 0,
    messagesPosted: 0,
    reactionsAdded: 0,
    filesUploaded: 0,
    moderationActions: 0,
    hermesBotMessages: 0
  };
}

export function createEmptyState(): StoreState {
  const now = nowMs();
  return {
    users: [],
    profileImages: [],
    sessions: [],
    personalAccessTokens: [],
    inviteCodes: [],
    teams: [],
    teamMembers: [],
    channels: [],
    channelMembers: [],
    posts: [],
    postEditHistory: [],
    reactions: [],
    customEmoji: [],
    files: [],
    preferences: [],
    statuses: [],
    bots: [],
    slashCommands: [],
    serverConfig: {},
    privacySettings: {
      id: createId(),
      showEmailAddress: false,
      showFullName: true,
      teammateNameDisplay: 'username',
      enableDiagnostics: false,
      enableTelemetry: false,
      enableSecurityAlerts: false,
      enableAdminNotices: false,
      enableUserNotices: false,
      enablePublicFileLinks: false,
      enableFileAttachments: true,
      enableCustomEmoji: false,
      enableEmojiPicker: true,
      enableBotAccountCreation: true,
      enableUserAccessTokens: true,
      enablePostSearch: true,
      enableFileSearch: true,
      updateAt: now
    },
    auditSequence: 0,
    auditLogs: [],
    auditOutbox: [],
    botOperationReceipts: [],
    hiveAdminAccountReceipts: [],
    supervisionPolicy: {
      id: createId(),
      mode: 'audit_only',
      blockedTerms: [],
      channelRestrictions: {},
      userRestrictions: {},
      agentRestrictions: {},
      fileRestrictions: {},
      createAt: now,
      updateAt: now
    },
    supervisionEvents: [],
    agentIdentities: [],
    agentConversationBindings: [],
    incomingWebhooks: [],
    outgoingWebhooks: [],
    metrics: emptyMetrics()
  };
}

export class JsonStore {
  private state: StoreState = createEmptyState();
  private readonly filePath: string | null;
  private writeQueue: Promise<void> = Promise.resolve();
  private persistenceHeld = false;

  public constructor(filePath: string | null, private readonly readOnly = false) {
    this.filePath = filePath;
  }

  public async initialize(): Promise<void> {
    if (this.filePath === null) {
      this.state = createEmptyState();
      return;
    }

    try {
      const raw = await readFile(this.filePath, 'utf8');
      this.state = hydrateState(JSON.parse(raw) as Partial<StoreState>);
      markEntities(this.state);
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
        if (this.readOnly) throw new Error('Read-only preflight requires an existing JSON store', { cause: error });
        this.state = createEmptyState();
        await this.persist();
        return;
      }
      throw error;
    }
  }

  public read<T>(reader: (state: Readonly<StoreState>) => T): T {
    if (this.persistenceHeld) throw new Error('Runtime persistence is uncertain; preserve retained storage and restart after review');
    return reader(this.state);
  }

  public incrementMetric(name: MetricName): void {
    this.state.metrics[name] += 1;
  }

  /** Readiness: refuses once a failed write has made persistence uncertain. */
  public health(): Promise<void> {
    if (this.persistenceHeld) return Promise.reject(new Error('persistence_held'));
    return Promise.resolve();
  }

  public async write<T>(writer: (state: StoreState) => T): Promise<T> {
    if (this.readOnly) throw new Error('Writes are disabled in preflight mode');
    const operation = this.writeQueue.then(async () => {
      if (this.persistenceHeld) throw new Error('Runtime persistence is uncertain; no subsequent writes are permitted');
      const current = this.state;
      const baselineMetrics = { ...current.metrics };
      const { draft, commit, discard } = createDraft(current);
      let result: T;
      try { result = writer(draft); } catch (error) { discard(); throw error; }
      const { next } = commit();
      try { await this.persist(next); } catch (error) { this.persistenceHeld = true; throw error; }
      mergeConcurrentMetricIncrements(next, current.metrics, baselineMetrics);
      this.state = next;
      return result;
    });
    this.writeQueue = operation.then(
      () => undefined,
      () => undefined
    );
    return operation;
  }

  public async close(): Promise<void> {
    await this.writeQueue;
    if (!this.readOnly && !this.persistenceHeld) await this.persist(this.state);
  }

  private async persist(state: StoreState = this.state): Promise<void> {
    if (this.filePath === null) {
      return;
    }

    await mkdir(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
    const tempPath = `${this.filePath}.${randomUUID()}.tmp`;
    try {
      await writeFile(tempPath, JSON.stringify(state), { flag: 'wx', mode: 0o600 });
      const staged = await open(tempPath, 'r+');
      try { await staged.sync(); } finally { await staged.close(); }
      await rename(tempPath, this.filePath);
      const directory = await open(path.dirname(this.filePath), 'r');
      try { await directory.sync(); } finally { await directory.close(); }
    } finally {
      await rm(tempPath, { force: true });
    }
  }
}

type RuntimeStateRow = {
  key: string;
  value: unknown;
  update_at: string;
};

type EntityRow = { collection: string; id: string; ord: number; value: unknown };

/** The marker of the per-entity layout (RuntimeState row `layout`). */
type LayoutMarker = {
  layout: 2;
  /** `update_at` of the `default` document this layout last wrote or migrated from. */
  legacyUpdateAt: string;
  migratedAt: number;
  mirroredAt: number;
};

const LEGACY_KEY = 'default';
const CORE_KEY = 'core';
const LAYOUT_KEY = 'layout';
const RUNTIME_STATE_DDL = 'CREATE TABLE IF NOT EXISTS "RuntimeState" ("key" TEXT PRIMARY KEY, "value" JSONB NOT NULL, "update_at" BIGINT NOT NULL)';
// The same table and index as prisma/migrations/202611280000_runtime_entity, so a store created
// before migrations ran (local development) matches the migrated schema.
const RUNTIME_ENTITY_DDL = [
  'CREATE TABLE IF NOT EXISTS "RuntimeEntity" ("collection" TEXT NOT NULL, "id" TEXT NOT NULL, "ord" DOUBLE PRECISION NOT NULL, "value" JSONB NOT NULL, CONSTRAINT "RuntimeEntity_pkey" PRIMARY KEY ("collection","id"))',
  'CREATE INDEX IF NOT EXISTS "RuntimeEntity_collection_ord_idx" ON "RuntimeEntity"("collection", "ord")',
  'CREATE INDEX IF NOT EXISTS "RuntimeEntity_collection_ord_id_idx" ON "RuntimeEntity"("collection", "ord", "id")'
];
const MIGRATION_LOCK = 734258420;
const UPSERT_BATCH = 500;
const ENTITY_READ_BATCH = 1000;
const UPSERT_STATE_SQL = 'INSERT INTO "RuntimeState" ("key", "value", "update_at") VALUES ($1, $2::jsonb, $3) ON CONFLICT ("key") DO UPDATE SET "value" = EXCLUDED."value", "update_at" = EXCLUDED."update_at"';

/** Row keys and order of one entity collection, as stored. */
export class EntityIndex {
  public readonly keyOf = new WeakMap<object, string>();
  public readonly ord = new Map<string, number>();
}

export type EntityPlan = { collection: EntityCollection; upserts: { id: string; ord: number; value: object }[]; deletes: string[] };

/** What writes have stored so far; the load test reads it to bound the cost of one write. */
export type PostgresWriteStats = { writes: number; rowsUpserted: number; rowsDeleted: number; coreBytes: number; entityBytes: number };

export type PostgresStoreOptions = {
  /** Seconds between mirrors of the whole state into the `default` document; 0 mirrors only at shutdown. */
  legacyMirrorSeconds?: number;
};

/**
 * Postgres persistence with one row per element of the collections that grow with history
 * (`RuntimeEntity`: posts, edit history, reactions, files, audit and supervision events) and one
 * small document for everything else (RuntimeState `core`). A write stores only the rows and core
 * fields it changed, in one transaction.
 *
 * Earlier releases read and write the whole state as the RuntimeState `default` document. That
 * document is kept as a mirror, rewritten at shutdown (a drained stop, which every manager backup,
 * upgrade and rollback does, leaves it current) and every `legacyMirrorSeconds`, so a rollback to an
 * earlier release keeps the data written since the upgrade. When an earlier release has written
 * `default` after the last mirror (it ran after a rollback), the next start migrates from it again;
 * otherwise the rows are authoritative.
 */
export class PostgresStore {
  private state: StoreState = createEmptyState();
  private readonly prisma: PrismaClient;
  private writeQueue: Promise<void> = Promise.resolve();
  private persistenceHeld = false;
  private readonly indexes = new Map<EntityCollection, EntityIndex>(ENTITY_COLLECTIONS.map((collection) => [collection, new EntityIndex()]));
  /** A write happened since the `default` mirror was last rewritten. */
  private mirrorDirty = false;
  private closing = false;
  private mirrorTimer: NodeJS.Timeout | null = null;
  private lastLegacyUpdateAt = 0;
  private readonly mirrorSeconds: number;
  public readonly stats: PostgresWriteStats = { writes: 0, rowsUpserted: 0, rowsDeleted: 0, coreBytes: 0, entityBytes: 0 };

  public constructor(databaseUrl: string, private readonly readOnly = false, options: PostgresStoreOptions = {}) {
    this.prisma = new PrismaClient({
      datasources: { db: { url: databaseUrl } }
    });
    this.mirrorSeconds = options.legacyMirrorSeconds ?? 0;
  }

  public async initialize(): Promise<void> {
    if (!this.readOnly) {
      await this.prisma.$executeRawUnsafe(RUNTIME_STATE_DDL);
      for (const statement of RUNTIME_ENTITY_DDL) await this.prisma.$executeRawUnsafe(statement);
    }
    // A migration re-checks the rows under its lock; if another start changed them meanwhile, decide again.
    for (let attempt = 0; ; attempt += 1) {
      const snapshot = await this.prisma.$transaction(async (tx) => {
        const { legacy, core, marker } = await readLayoutRows(tx);
        if (core !== undefined && layoutCurrent(legacy, core, marker)) {
          return { legacy, state: await this.loadEntityLayout(tx, core.value as Partial<StoreState>), current: true };
        }
        if (legacy === undefined) {
          if (this.readOnly) throw new Error('Read-only preflight requires an existing RuntimeState row');
          if (core !== undefined) throw new Error('RuntimeState has a core document but no layout marker; preserve the database and inspect it before starting');
          return { legacy, state: createEmptyState(), current: false };
        }
        const [document] = await tx.$queryRawUnsafe<{ value: Partial<StoreState> }[]>(
          'SELECT "value" FROM "RuntimeState" WHERE "key" = $1', LEGACY_KEY
        );
        if (!document) throw new Error('RuntimeState legacy document disappeared during startup');
        return { legacy, state: hydrateState(document.value), current: false };
      }, { isolationLevel: 'RepeatableRead', timeout: 600_000, maxWait: 30_000 });
      const { legacy, state, current } = snapshot;
      if (legacy !== undefined) this.lastLegacyUpdateAt = Math.max(this.lastLegacyUpdateAt, Number(legacy.update_at));
      if (current) {
        this.state = state;
        // The rows can be newer than the mirror after an interrupted shutdown.
        this.mirrorDirty = !this.readOnly;
        break;
      }
      if (this.readOnly) {
        this.state = state;
        this.register(state);
        break;
      }
      if (await this.migrate(state, legacy?.update_at ?? null)) {
        this.state = state;
        break;
      }
      if (attempt >= 2) throw new Error('RuntimeState kept changing during the layout migration; another writer may be running');
    }
    if (!this.readOnly && this.mirrorSeconds > 0) {
      this.mirrorTimer = setInterval(() => {
        if (this.mirrorDirty && !this.persistenceHeld) void this.enqueueMirror().catch(() => {
          console.warn('Postgres compatibility mirror could not be updated. The next clean stop will retry.');
        });
      }, this.mirrorSeconds * 1000);
      this.mirrorTimer.unref();
    }
  }

  public read<T>(reader: (state: Readonly<StoreState>) => T): T {
    if (this.persistenceHeld) throw new Error('Runtime persistence is uncertain; preserve retained storage and restart after review');
    return reader(this.state);
  }

  public incrementMetric(name: MetricName): void {
    this.state.metrics[name] += 1;
  }

  /** Readiness: persistence is trusted and the database answers. */
  public async health(): Promise<void> {
    if (this.persistenceHeld) throw new Error('persistence_held');
    await this.prisma.$queryRawUnsafe('SELECT 1');
  }

  public async write<T>(writer: (state: StoreState) => T): Promise<T> {
    if (this.readOnly) throw new Error('Writes are disabled in preflight mode');
    // After close began, a write could reach the rows but miss the final mirror.
    if (this.closing) throw new Error('The store is closing; no further writes are accepted');
    const operation = this.writeQueue.then(async () => {
      if (this.persistenceHeld) throw new Error('Runtime persistence is uncertain; no subsequent writes are permitted');
      const current = this.state;
      const baselineMetrics = { ...current.metrics };
      const { draft, commit, discard } = createDraft(current);
      let result: T;
      try { result = writer(draft); } catch (error) { discard(); throw error; }
      const committed = commit();
      const plans = [...committed.entities].map(([collection, change]) => planEntityChange(collection, this.index(collection), change));
      try {
        await this.persistWrite(committed.next, committed.touched, plans);
      } catch (error) {
        this.persistenceHeld = true;
        throw error;
      }
      for (const plan of plans) applyPlan(this.index(plan.collection), plan);
      this.mirrorDirty = true;
      mergeConcurrentMetricIncrements(committed.next, current.metrics, baselineMetrics);
      this.state = committed.next;
      return result;
    });
    this.writeQueue = operation.then(
      () => undefined,
      () => undefined
    );
    return operation;
  }

  /** Rewrites the `default` document (the layout earlier releases read) from the current state. */
  public async mirrorLegacyDocument(): Promise<void> {
    if (this.readOnly) throw new Error('Writes are disabled in preflight mode');
    await this.enqueueMirror();
  }

  public async close(): Promise<void> {
    if (this.mirrorTimer !== null) clearInterval(this.mirrorTimer);
    this.mirrorTimer = null;
    this.closing = true;
    // The final mirror runs in the write queue, after every write accepted before close began.
    const final = this.writeQueue.then(async () => {
      if (!this.readOnly && !this.persistenceHeld && this.mirrorDirty) await this.mirror();
    });
    this.writeQueue = final.then(
      () => undefined,
      () => undefined
    );
    try {
      await final;
    } finally {
      await this.prisma.$disconnect();
    }
  }

  private index(collection: EntityCollection): EntityIndex {
    const index = this.indexes.get(collection);
    if (index === undefined) throw new Error(`Unknown entity collection ${collection}`);
    return index;
  }

  private enqueueMirror(): Promise<void> {
    const operation = this.writeQueue.then(async () => {
      if (this.persistenceHeld) throw new Error('Runtime persistence is uncertain; no subsequent writes are permitted');
      if (this.mirrorDirty) await this.mirror();
    });
    this.writeQueue = operation.then(
      () => undefined,
      () => undefined
    );
    return operation;
  }

  private async mirror(): Promise<void> {
    // Strictly newer than anything stored, so a later write by an earlier release always differs.
    const updateAt = Math.max(nowMs(), this.lastLegacyUpdateAt + 1);
    await this.prisma.$transaction(async (tx) => {
      // Assemble the legacy format within Postgres so Node never serializes the full journal.
      const collections = ENTITY_COLLECTIONS.map((_, i) => `$${i + 4}`).join(', ');
      await tx.$executeRawUnsafe(`
        INSERT INTO "RuntimeState" ("key", "value", "update_at")
        SELECT $1, $2::jsonb || jsonb_object_agg(wanted.name, COALESCE(rows.value, '[]'::jsonb)), $3
        FROM unnest(ARRAY[${collections}]::text[]) AS wanted(name)
        LEFT JOIN LATERAL (
          SELECT jsonb_agg(entity."value" ORDER BY entity."ord", entity."id") AS value
          FROM "RuntimeEntity" entity WHERE entity."collection" = wanted.name
        ) rows ON TRUE
        ON CONFLICT ("key") DO UPDATE SET "value" = EXCLUDED."value", "update_at" = EXCLUDED."update_at"`,
        LEGACY_KEY, JSON.stringify(coreDocument(this.state)), updateAt, ...ENTITY_COLLECTIONS
      );
      await tx.$executeRawUnsafe(
        'UPDATE "RuntimeState" SET "value" = "value" || $2::jsonb, "update_at" = $3 WHERE "key" = $1',
        LAYOUT_KEY, JSON.stringify({ legacyUpdateAt: String(updateAt), mirroredAt: updateAt }), updateAt
      );
    }, { timeout: 600_000, maxWait: 30_000 });
    this.lastLegacyUpdateAt = updateAt;
    this.mirrorDirty = false;
  }

  /**
   * Moves a whole-document state into the per-entity layout in one transaction: every row is
   * replaced and the core document and layout marker are written with them, so an interrupted
   * migration leaves nothing behind and runs again at the next start. The `default` document is
   * left as it was (the marker names its `update_at`), so an earlier release started on this
   * database instead still reads the same data.
   */
  private async migrate(state: StoreState, legacyUpdateAt: string | null): Promise<boolean> {
    const plans: EntityPlan[] = ENTITY_COLLECTIONS.map((collection) => {
      const used = new Set<string>();
      return { collection, upserts: state[collection].map((element, position) => ({ id: uniqueKey(element, used, position), ord: position, value: element })), deletes: [] };
    });
    const now = nowMs();
    const updateAt = legacyUpdateAt === null ? Math.max(now, this.lastLegacyUpdateAt + 1) : null;
    const marker: LayoutMarker = { layout: 2, legacyUpdateAt: legacyUpdateAt ?? String(updateAt), migratedAt: now, mirroredAt: updateAt ?? 0 };
    const migrated = await this.prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(${String(MIGRATION_LOCK)})`);
      // Decide again under the lock: another start may have migrated, or an earlier release written `default`.
      const current = await readLayoutRows(tx);
      if (layoutCurrent(current.legacy, current.core, current.marker) || (current.legacy?.update_at ?? null) !== legacyUpdateAt) return false;
      await tx.$executeRawUnsafe('DELETE FROM "RuntimeEntity"');
      for (const plan of plans) await upsertRows(tx, plan.collection, plan.upserts);
      await tx.$executeRawUnsafe(UPSERT_STATE_SQL, CORE_KEY, JSON.stringify(coreDocument(state)), now);
      if (updateAt !== null) await tx.$executeRawUnsafe(UPSERT_STATE_SQL, LEGACY_KEY, JSON.stringify(state), updateAt);
      await tx.$executeRawUnsafe(UPSERT_STATE_SQL, LAYOUT_KEY, JSON.stringify(marker), now);
      return true;
    }, { timeout: 600_000, maxWait: 30_000 });
    if (!migrated) return false;
    if (updateAt !== null) this.lastLegacyUpdateAt = updateAt;
    for (const plan of plans) applyPlan(this.index(plan.collection), plan);
    markEntities(state);
    this.mirrorDirty = false;
    return true;
  }

  private async loadEntityLayout(client: RawQuerier, core: Partial<StoreState>): Promise<StoreState> {
    const collections = Object.fromEntries<object[]>(
      ENTITY_COLLECTIONS.map(collection => [collection, []])
    ) as Record<EntityCollection, object[]>;
    let after: EntityRow | undefined;
    for (;;) {
      const rows: EntityRow[] = after === undefined
        ? await client.$queryRawUnsafe<EntityRow[]>(
          'SELECT "collection", "id", "ord", "value" FROM "RuntimeEntity" ORDER BY "collection", "ord", "id" LIMIT $1', ENTITY_READ_BATCH
        )
        : await client.$queryRawUnsafe<EntityRow[]>(
          'SELECT "collection", "id", "ord", "value" FROM "RuntimeEntity" WHERE ("collection", "ord", "id") > ($1, $2, $3) ORDER BY "collection", "ord", "id" LIMIT $4',
          after.collection, after.ord, after.id, ENTITY_READ_BATCH
        );
      for (const row of rows) {
        if (!isEntityCollection(row.collection)) throw new Error(`RuntimeEntity holds an unknown collection ${row.collection}; preserve the database and inspect it before starting`);
        const element = row.value as object;
        collections[row.collection].push(element);
        const index = this.index(row.collection);
        index.keyOf.set(element, row.id);
        index.ord.set(row.id, row.ord);
      }
      if (rows.length < ENTITY_READ_BATCH) break;
      after = rows.at(-1);
    }
    const document = { ...core, ...collections } as Partial<StoreState>;
    const state = hydrateState(document);
    // Hydration can repair older audit records by replacing their objects.
    if (state.auditLogs !== document.auditLogs) {
      const index = this.index('auditLogs');
      state.auditLogs.forEach((record, position) => {
        const previous = document.auditLogs?.[position];
        const key = previous && index.keyOf.get(previous);
        if (key !== undefined) index.keyOf.set(record, key);
      });
    }
    markEntities(state);
    return state;
  }

  /** Indexes a state that is not stored in this layout yet (read-only preflight). */
  private register(state: StoreState): void {
    for (const collection of ENTITY_COLLECTIONS) {
      const index = this.index(collection);
      const used = new Set<string>();
      state[collection].forEach((element, position) => {
        const id = uniqueKey(element, used, position);
        index.keyOf.set(element, id);
        index.ord.set(id, position);
      });
    }
    markEntities(state);
  }

  private async persistWrite(state: StoreState, touched: ReadonlySet<keyof StoreState>, plans: EntityPlan[]): Promise<void> {
    const patch: Record<string, unknown> = {};
    for (const field of touched) if (!isEntityCollection(field)) patch[field] = state[field];
    const corePatch = Object.keys(patch).length > 0 ? JSON.stringify(patch) : null;
    let entityBytes = 0;
    await this.prisma.$transaction(async (tx) => {
      if (corePatch !== null) {
        const updated = await tx.$executeRawUnsafe('UPDATE "RuntimeState" SET "value" = "value" || $2::jsonb, "update_at" = $3 WHERE "key" = $1', CORE_KEY, corePatch, nowMs());
        if (updated !== 1) await tx.$executeRawUnsafe(UPSERT_STATE_SQL, CORE_KEY, JSON.stringify(coreDocument(state)), nowMs());
      }
      for (const plan of plans) {
        if (plan.deletes.length > 0) {
          await tx.$executeRawUnsafe('DELETE FROM "RuntimeEntity" WHERE "collection" = $1 AND "id" = ANY($2::text[])', plan.collection, plan.deletes);
        }
        entityBytes += await upsertRows(tx, plan.collection, plan.upserts);
      }
    }, { timeout: 120_000, maxWait: 30_000 });
    this.stats.writes += 1;
    this.stats.coreBytes += corePatch?.length ?? 0;
    this.stats.entityBytes += entityBytes;
    for (const plan of plans) {
      this.stats.rowsUpserted += plan.upserts.length;
      this.stats.rowsDeleted += plan.deletes.length;
    }
  }
}

type RawExecutor = { $executeRawUnsafe: (query: string, ...values: unknown[]) => Promise<number> };

/** Upserts rows in bounded batches; returns the JSON bytes sent. */
async function upsertRows(tx: RawExecutor, collection: string, rows: readonly { id: string; ord: number; value: object }[]): Promise<number> {
  let bytes = 0;
  for (let start = 0; start < rows.length; start += UPSERT_BATCH) {
    const batch = JSON.stringify(rows.slice(start, start + UPSERT_BATCH));
    bytes += batch.length;
    await tx.$executeRawUnsafe(
      'INSERT INTO "RuntimeEntity" ("collection", "id", "ord", "value") SELECT $1, x."id", x."ord", x."value" FROM jsonb_to_recordset($2::jsonb) AS x("id" TEXT, "ord" DOUBLE PRECISION, "value" JSONB) ON CONFLICT ("collection", "id") DO UPDATE SET "ord" = EXCLUDED."ord", "value" = EXCLUDED."value"',
      collection, batch
    );
  }
  return bytes;
}

type RawQuerier = { $queryRawUnsafe: <T>(query: string, ...values: unknown[]) => Promise<T> };

async function readLayoutRows(client: RawQuerier): Promise<{ legacy: RuntimeStateRow | undefined; core: RuntimeStateRow | undefined; marker: LayoutMarker | null }> {
  const rows = await client.$queryRawUnsafe<RuntimeStateRow[]>(
    'SELECT "key", CASE WHEN "key" <> $1 THEN "value" END AS "value", "update_at"::text AS "update_at" FROM "RuntimeState" WHERE "key" IN ($1, $2, $3)', LEGACY_KEY, CORE_KEY, LAYOUT_KEY
  );
  return {
    legacy: rows.find((row) => row.key === LEGACY_KEY),
    core: rows.find((row) => row.key === CORE_KEY),
    marker: parseMarker(rows.find((row) => row.key === LAYOUT_KEY)?.value)
  };
}

/** The rows are authoritative: migrated, and `default` unchanged since this layout last wrote or read it. */
function layoutCurrent(legacy: RuntimeStateRow | undefined, core: RuntimeStateRow | undefined, marker: LayoutMarker | null): boolean {
  return marker !== null && core !== undefined && (legacy === undefined || legacy.update_at === marker.legacyUpdateAt);
}

function parseMarker(value: unknown): LayoutMarker | null {
  if (typeof value !== 'object' || value === null) return null;
  const marker = value as Partial<LayoutMarker>;
  return marker.layout === 2 && typeof marker.legacyUpdateAt === 'string' ? (marker as LayoutMarker) : null;
}

/** The state without its entity collections (RuntimeState `core`). */
function coreDocument(state: StoreState): Record<string, unknown> {
  const document: Record<string, unknown> = {};
  for (const [field, value] of Object.entries(state)) if (!isEntityCollection(field)) document[field] = value;
  return document;
}

function markEntities(state: StoreState): void {
  for (const collection of ENTITY_COLLECTIONS) markCommitted(state[collection]);
}

/** The element's own ID as its row key, unless it has none or an earlier element already uses it. */
function uniqueKey(element: object, used: Set<string>, position: number): string {
  const id = (element as { id?: unknown }).id;
  const base = typeof id === 'string' && id !== '' ? id : '';
  let key = base === '' ? `~${String(position)}` : base;
  for (let attempt = 0; used.has(key); attempt += 1) key = `${base}~${String(position)}~${String(attempt)}`;
  used.add(key);
  return key;
}

function newKey(value: object, index: EntityIndex, used: Set<string>): string {
  const id = (value as { id?: unknown }).id;
  const base = typeof id === 'string' && id !== '' ? id : '';
  let key = base === '' ? `~${randomUUID()}` : base;
  while (index.ord.has(key) || used.has(key)) key = `${base}~${randomUUID()}`;
  used.add(key);
  return key;
}

/** Which rows a committed entity change upserts and deletes, with their order keys. */
export function planEntityChange(collection: EntityCollection, index: EntityIndex, change: EntityChange): EntityPlan {
  return (change.shape === 'general' ? null : planInPlace(collection, index, change)) ?? planGeneral(collection, index, change);
}

/** Changed elements kept in place and new ones appended: no scan of the collection. */
function planInPlace(collection: EntityCollection, index: EntityIndex, change: EntityChange): EntityPlan | null {
  const upserts: EntityPlan['upserts'] = [];
  for (const [value, origin] of change.changed) {
    if (origin === null || !index.keyOf.has(origin)) continue; // new elements: below
    const key = index.keyOf.get(origin);
    const ord = key === undefined ? undefined : index.ord.get(key);
    if (key === undefined || ord === undefined) return null;
    upserts.push({ id: key, ord, value });
  }
  const last = change.base.at(-1);
  const lastKey = last === undefined ? undefined : index.keyOf.get(last);
  let ord = last === undefined ? 0 : lastKey === undefined ? undefined : index.ord.get(lastKey);
  if (ord === undefined) return null;
  const used = new Set<string>();
  for (let position = change.base.length; position < change.next.length; position += 1) {
    const value = change.next[position];
    if (value === undefined) return null;
    const origin = change.changed.get(value);
    if (origin === undefined || (origin !== null && index.keyOf.has(origin))) return null; // an element that is stored already
    ord += 1;
    upserts.push({ id: newKey(value, index, used), ord, value });
  }
  if (upserts.length !== change.changed.size) return null;
  return { collection, upserts, deletes: [] };
}

function planGeneral(collection: EntityCollection, index: EntityIndex, change: EntityChange): EntityPlan {
  const keys: string[] = [];
  const stored: (number | undefined)[] = [];
  const seen = new Set<string>();
  const fresh = new Set<string>();
  for (const value of change.next) {
    const origin = change.changed.get(value);
    let key = index.keyOf.get(value) ?? (origin === null || origin === undefined ? undefined : index.keyOf.get(origin));
    if (key !== undefined && (seen.has(key) || !index.ord.has(key))) key = undefined;
    const ord = key === undefined ? undefined : index.ord.get(key);
    key ??= newKey(value, index, fresh);
    seen.add(key);
    keys.push(key);
    stored.push(ord);
  }
  const deletes: string[] = [];
  for (const element of change.base) {
    const key = index.keyOf.get(element);
    if (key !== undefined && !seen.has(key)) deletes.push(key);
  }
  const ords = assignOrds(stored);
  const upserts: EntityPlan['upserts'] = [];
  change.next.forEach((value, position) => {
    const ord = ords.values[position];
    const key = keys[position];
    if (ord === undefined || key === undefined) throw new Error('Entity plan lost a position');
    if (ords.renumbered || stored[position] !== ord || change.changed.has(value)) upserts.push({ id: key, ord, value });
  });
  return { collection, upserts, deletes };
}

/**
 * Order keys for each position, given the stored key of each kept element (undefined for a new
 * one). Stored keys are kept while they ascend and new elements fit between their neighbours;
 * otherwise (reordering, or a gap too narrow to split) every position is renumbered.
 */
export function assignOrds(stored: readonly (number | undefined)[]): { values: number[]; renumbered: boolean } {
  const renumber = { values: stored.map((_ord, position) => position), renumbered: true };
  let previous = -Infinity;
  for (const ord of stored) {
    if (ord === undefined) continue;
    if (!(ord > previous)) return renumber;
    previous = ord;
  }
  const values = new Array<number>(stored.length);
  let low: number | undefined;
  let position = 0;
  while (position < stored.length) {
    const ord = stored[position];
    if (ord !== undefined) {
      values[position] = ord;
      low = ord;
      position += 1;
      continue;
    }
    let end = position;
    while (end < stored.length && stored[end] === undefined) end += 1;
    const high = stored[end];
    const count = end - position;
    if (low !== undefined && high !== undefined && (high - low) / (count + 1) <= Math.max(1, Math.abs(low), Math.abs(high)) * 1e-9) return renumber;
    for (let offset = 0; offset < count; offset += 1) {
      values[position + offset] =
        low === undefined && high === undefined ? offset
          : low === undefined ? (high ?? 0) - (count - offset)
            : high === undefined ? low + offset + 1
              : low + ((high - low) * (offset + 1)) / (count + 1);
    }
    position = end;
  }
  return { values, renumbered: false };
}

function applyPlan(index: EntityIndex, plan: EntityPlan): void {
  for (const key of plan.deletes) index.ord.delete(key);
  for (const row of plan.upserts) {
    index.ord.set(row.id, row.ord);
    index.keyOf.set(row.value, row.id);
  }
}

/** Fills collections that older persisted documents lack; both stores read the same document shape. */
function hydrateState(input: Partial<StoreState>): StoreState {
  const empty = createEmptyState();
  const auditLogs = hydrateAuditLogs(input.auditLogs ?? empty.auditLogs);
  return {
    ...empty,
    ...input,
    users: input.users ?? empty.users,
    profileImages: input.profileImages ?? empty.profileImages,
    sessions: input.sessions ?? empty.sessions,
    personalAccessTokens: input.personalAccessTokens ?? empty.personalAccessTokens,
    inviteCodes: input.inviteCodes ?? empty.inviteCodes,
    teams: input.teams ?? empty.teams,
    teamMembers: input.teamMembers ?? empty.teamMembers,
    channels: input.channels ?? empty.channels,
    channelMembers: input.channelMembers ?? empty.channelMembers,
    posts: input.posts ?? empty.posts,
    postEditHistory: input.postEditHistory ?? empty.postEditHistory,
    reactions: input.reactions ?? empty.reactions,
    customEmoji: input.customEmoji ?? empty.customEmoji,
    files: input.files ?? empty.files,
    preferences: input.preferences ?? empty.preferences,
    statuses: input.statuses ?? empty.statuses,
    bots: input.bots ?? empty.bots,
    slashCommands: input.slashCommands ?? empty.slashCommands,
    serverConfig: input.serverConfig ?? empty.serverConfig,
    privacySettings: input.privacySettings ?? empty.privacySettings,
    auditSequence: auditLogs.reduce((max, record) => Math.max(max, record.exportSequence), Math.max(input.auditSequence ?? 0, 0)),
    auditLogs,
    auditOutbox: input.auditOutbox ?? empty.auditOutbox,
    botOperationReceipts: input.botOperationReceipts ?? empty.botOperationReceipts,
    hiveAdminAccountReceipts: validatedHiveAdminAccountReceipts(input.hiveAdminAccountReceipts ?? empty.hiveAdminAccountReceipts),
    supervisionPolicy: input.supervisionPolicy ?? empty.supervisionPolicy,
    supervisionEvents: input.supervisionEvents ?? empty.supervisionEvents,
    agentIdentities: input.agentIdentities ?? empty.agentIdentities,
    agentConversationBindings: input.agentConversationBindings ?? empty.agentConversationBindings,
    incomingWebhooks: input.incomingWebhooks ?? empty.incomingWebhooks,
    outgoingWebhooks: input.outgoingWebhooks ?? empty.outgoingWebhooks,
    metrics: input.metrics ?? empty.metrics
  };
}

function hydrateAuditLogs(records: AuditLogRecord[]): AuditLogRecord[] {
  const legacyCount = records.filter((record) => !Number.isSafeInteger(record.exportSequence) || record.exportSequence < 1).length;
  if (legacyCount === 0) return records;
  const assigned = new Map<string, number>();
  records.slice().reverse().forEach((record, index) => {
    assigned.set(record.id, index + 1);
  });
  return records.map((record) => ({
    ...record,
    exportSequence: Number.isSafeInteger(record.exportSequence) && record.exportSequence > 0
      ? record.exportSequence
      : assigned.get(record.id) ?? 1
  }));
}

function mergeConcurrentMetricIncrements(draft: StoreState, current: Readonly<MetricsRecord>, baseline: Readonly<MetricsRecord>): void {
  for (const name of metricNames) {
    draft.metrics[name] += current[name] - baseline[name];
  }
}

export type StateStore = Pick<JsonStore, 'initialize' | 'read' | 'incrementMetric' | 'write' | 'close' | 'health'>;
