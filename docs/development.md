# Source development

For a server installation, use the [published container distribution](containers.md).
This guide is for changing ChatterMost from a source checkout. The runtime is
strict TypeScript/Hono with Mattermost-compatible REST at `/api/v4` and WebSocket
at `/api/v4/websocket`. The compiler enables strict nullability, exact optional
properties, checked indexed access and unused-code/implicit-return checks.

Local JSON storage is useful for development. Production Compose uses Postgres
with one `RuntimeState` document behind the same service layer; the normalized
Prisma tables also define the migration/compatibility schema. Keep one writer.
See [storage scaling](#storage-scaling) for how writes are persisted.

Use a patched Node version supported by [`package.json`](../package.json); `.nvmrc` pins the
source-development version. Install dependencies and create a private development
environment without overwriting an existing `.env`:

```bash
npm ci
cp -n .env.example .env
chmod 600 .env
# Set unique ADMIN_PASSWORD, COOKIE_SECRET, and TOKEN_HASH_SECRET in .env.
npm run dev
```

The default `STORE_BACKEND=json` uses local files. Startup bootstraps the configured
administrator and default records; a separate seed command is unnecessary. The
listener uses `PORT` (default `8065`); `SERVER_URL` is the browser-facing origin and
does not change the listening port. `.env` must remain mode `600`.

For optional local Postgres development, set `STORE_BACKEND=postgres`, a unique
`POSTGRES_PASSWORD` and a matching `DATABASE_URL` in the private `.env`. The source
Compose file exposes only Postgres on loopback port `55432`; use a distinct project
so it cannot reuse an operator installation's volumes:

```bash
docker compose -p chattermost-dev up -d --wait postgres
npm run db:migrate
npm run dev
```

If port `55432` is occupied, set `POSTGRES_PORT` and update `DATABASE_URL` to match.
The source `docker-compose.yml` is a development/native Postgres helper; it is not
the distributable stack in `distribution/compose.yaml`.

## Verification

Run the full gate before finishing code changes:

```bash
npm audit --audit-level=moderate
npm run privacy:check
npm run privacy:test
npm run check:doc-versions
npm run container:test
npm run typecheck
npm run lint
npm run test:unit
npm run build
npx playwright install chromium
npx playwright test
```

For UI changes, also capture and inspect screenshots. Keep local screenshots and
traces under ignored `output/playwright/`; never publish live evidence.

Optional real-Postgres runtime smoke, against a disposable database configured
with the synthetic credentials below:

```bash
CHATTERMOST_POSTGRES_TEST_URL="postgresql://chattermost_app:dev-postgres-password@127.0.0.1:55432/chattermost?schema=public" \
  npx vitest run tests/vitest/postgres-store.test.ts
```

## Storage scaling

The whole `StoreState` lives in memory. Each write runs against a copy-on-write
draft (`createDraft` in `src/server/store-draft.ts`): a top-level field such as
`sessions` is copied only when the writer reads or assigns it, and untouched fields
are shared with the previous state, which is never mutated. The collections that
grow with history (`posts`, `postEditHistory`, `reactions`, `files`, `auditLogs`,
`supervisionEvents`) go further: the writer gets a proxy of the array whose
elements are copy-on-write proxies too, so a write copies only the elements it
changes and the store learns exactly which elements are new, changed or gone.
A writer that throws leaves nothing behind (`discard`).

**Postgres** keeps one `RuntimeEntity` row per element of those collections
(`collection`, `id`, `ord`, `value` JSONB; `ord` keeps the in-memory order) and the
rest of the state as the small `RuntimeState` document `core`. A write upserts
and deletes only the rows it changed and merges the touched core fields
(`value || patch`), all in one transaction, so a crash leaves either the old or
the new state. Order keys are kept while they still ascend; new elements get keys
between their neighbours (appends after the last, prepends before the first), and
only a reordering such as a sort renumbers a collection.

**Compatibility with earlier releases.** Releases up to 0.11.0 read and write the
whole state as the `RuntimeState` document `default`. The store keeps that
document as a **mirror**: it is rewritten at every clean shutdown (the manager's
backup, upgrade and rollback all drain the app first). Set
`LEGACY_STATE_MIRROR_SECONDS` to a positive interval to mirror during operation.
The default is 0 (clean shutdown only). A third row,
`layout`, records the `update_at` of the `default` document the rows last matched.
At start:

- `layout` matches `default`: the rows and `core` are loaded (the normal case).
- No `layout` yet, or `default` was written by an earlier release since the last
  mirror (it ran after a rollback): the store **migrates** from `default`. One
  transaction replaces every row, writes `core` and writes `layout`; `default` is
  left as it was. An interrupted migration rolls back completely and simply runs
  again at the next start, so it is idempotent and resumable.
- A read-only preflight on a database not migrated yet reads `default` and writes
  nothing.

So `rollback` to 0.9.0, 0.10.0 or 0.11.0 keeps working and keeps the messages
written since the upgrade, and the next upgrade picks up what the earlier release
wrote meanwhile. The exception is a crash (no clean shutdown) followed by a
rollback: the earlier release then misses what was written after the last mirror.
The migration adds only a table and an index (`schema_generation` stays 1).

The JSON store (development and tests) still rewrites its whole file compactly.

`tests/vitest/store-scaling.test.ts` guards the in-memory cost (a post write with
100,000 stored posts; it took about 400 ms before per-element drafts) and
`tests/vitest/postgres-store.test.ts` runs the load test against real Postgres in
CI: 100,000 posts migrated, then each post write stores two rows and a few KB,
with a bounded median duration. It also proves the migration, the mirror, the
re-migration after an earlier release wrote `default`, and a failing migration
leaving nothing behind.

Next step: stop holding all history in memory. Serve channel pages, search and
`since=` changes from indexed queries on `RuntimeEntity` (or the normalized
tables) instead of the in-memory arrays, which a write still scans with `find`.
