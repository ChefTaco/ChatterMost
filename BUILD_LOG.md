# ChatterMost Build Log

- Postgres stores posts, edit history, reactions, files, audit and supervision
  events as one `RuntimeEntity` row per element (new expansion-only migration) and
  the rest as the `RuntimeState` document `core`; drafts copy only the elements a
  write changes. The first start migrates the whole-state `default` document in
  one transaction and keeps it as a mirror (rewritten at shutdown and every
  `LEGACY_STATE_MIRROR_SECONDS`) so rollback to 0.9.0-0.11.0 keeps working; a start
  after an earlier release wrote it migrates again. A 100,000-post Postgres load
  test bounds the rows, bytes and median duration of a post write.
- Setting a channel `retention_days` (patch API or Policy form) requires a
  system admin and writes `channel.retention_changed` with old and new values.
  Retention purges threads as a unit by their newest post and broadcasts
  `post_deleted` for each purged post. `channelChangesSince` caps by most
  recent change time instead of creation time.
- `@hivemagnus/hive-common` moves to ^0.7.0: readiness runs are shared between
  concurrent probes and the verifier reads userinfo with a 64 KiB bound. Its new
  `/rate-limit` module is not adopted yet; ChatterMost keeps its own trusted-proxy
  resolver and Redis-backed abuse counters.
- Store writes use copy-on-write drafts: only the top-level fields a writer
  touches are copied, and Postgres persists just those fields with one atomic
  JSONB merge (`value || patch`), falling back to a whole-document write when
  needed. The JSON store is written compactly. A 100,000-post regression test
  guards that writes not touching posts stay independent of history size, and
  CI now runs the real-Postgres store tests.
- `GET /api/v4/metrics/prometheus` renders counters and gauges in the
  Prometheus text format for admins or a `METRICS_TOKEN_SHA256` bearer token.
  `/health/ready` now runs a `store` check (persistence not held; `SELECT 1` on
  Postgres) and the image health check probes readiness instead of ping.
- Deleting a post now soft-deletes its attachments, and the hourly sweep removes
  the bytes of deleted files and of uploads no post references after
  `ORPHAN_UPLOAD_GRACE_HOURS` (default 168). `DELETED_POST_PURGE_DAYS` (default
  0, off) clears the text, edit history and reactions of long-deleted posts.
  Admins can export one account's data (`GET /admin/users/:id/export`, with file
  downloads) and erase it (`POST /admin/users/:id/erase`, dry run by default,
  username confirmation), leaving an anonymous deactivated placeholder.
- `@hivemagnus/hive-common` moves to 0.6.1. Bot posts with a valid
  `x-hive-execution` header record it as `props.hive_execution` (clients cannot
  set it), and Oathweave JWKS/userinfo GETs are retried up to three times on
  network failures and 408/429/5xx with `/retry`. `PASSWORD_HASHING=scrypt`
  hashes new passwords with scrypt on the threadpool and rehashes bcrypt at the
  next successful sign-in; the default stays bcrypt so rollback keeps working.
- `toMattermostPostList` sends `order` newest first (stable for same-millisecond
  posts), and channel history fills `next_post_id`/`prev_post_id` from the page
  window like upstream. The native web UI sorts the conversation by
  `create_at` and shows search results in the order received.
- The lifecycle policy check knows stepping stones (0.3.2 and 0.8.0): a release
  must list the newest stone before it, and after 0.8.0 it may list only the
  stone and at most three newer sources, capping lifecycle runs at four per
  release. Older installations upgrade through the stone.
- Mobile push: with `PUSH_NOTIFICATION_SERVER` set, posts notify channel members
  without an open WebSocket whose registered mobile device and push preference
  match, through the push proxy's `/api/v1/send_push` (upstream payload,
  generic contents by default). A `REMOVE` answer clears the device
  registration. Client config and `/api/v4/push/status` report the transport.
- The Mattermost import helper reads bulk exports with their authors,
  timestamps, threads (nested or by root ID), reactions and direct messages,
  reports what it cannot carry over, and sends batches that the server applies
  in one write each, skipping posts already imported. The admin token comes
  from `CHATTERMOST_IMPORT_TOKEN` or a mode-600 `--token-file`; `--token` is
  rejected. The import route accepts up to 16 MiB.
- Incoming webhooks gained list, get, update (label, enabled), secret rotation
  and delete routes with `webhook.incoming.*` audit entries; creation checks
  that the channel exists, is active and includes the creator. Outgoing
  webhooks (`/api/v4/hooks/outgoing`, off unless `ENABLE_OUTGOING_WEBHOOKS`)
  send trigger-word matches in public channels to callback URLs and post JSON
  replies back. Delivery pins the vetted DNS answer and refuses loopback,
  private, link-local and reserved addresses unless the host is listed in
  `OUTGOING_WEBHOOK_ALLOWED_HOSTS`.
- Channel `retention_days` is now enforced. An hourly purge deletes posts older
  than the limit, with their edit history, reactions and attachment files, plus
  old unattached uploads. Each purge writes one `channel.retention_purged` audit
  entry per channel. Channels without a limit keep everything. The admin Policy
  form now saves the limit on the channel. Values saved by earlier releases were
  stored in the agent policy and never applied; they move to the channel at
  startup, so they take effect on upgrade.
- `GET /channels/:id/posts?since=` returns every change since the timestamp
  (up to 1,000), deletions included as redacted tombstones, instead of one page
  of live posts. Deleting a post now also advances its `update_at`.
- Post search returns the newest 100 matches instead of the oldest.
- The agent policy simulator reports the enforced channel and membership rules,
  with reasons, instead of always answering "allowed".
- Product-owned immutable browser conversation schemas and OpenAPI snapshots
  now cover the native routes consumed by shared browser applications.

## Public source baseline

The public source snapshot includes the TypeScript/Hono application, service and storage layers, database migrations, deployment tools, documentation, and automated checks. Operator-specific deployment records and historical work logs belong in private storage.

The source uses generic deployment examples and includes Apache-2.0 licensing, contributor privacy guidance, and a publication check in CI. Run the gates in AGENTS.md before recording validation results. Keep future entries focused on public changes and omit deployment receipts, private identities, and runtime data.

Development tooling pins `minimatch` to `11.0.3` because the current lint packages still request the affected 10.x line. CI checks the full dependency audit at moderate severity and above, alongside privacy and application checks.

Live conversation refreshes preserve the focused composer and its selection synchronously, including a refresh between Shift and Enter. Browser regression coverage forces that refresh and checks that the newline lands at the original caret.

Container baseline 0.2.3 adds a separate digest-pinned Compose distribution and
native AMD64/ARM64 release pipeline. The application image runs without root,
excludes build tools, generates its native Prisma engine, and carries Apache-2.0
and dependency notices. Protected installation secrets, private networks, explicit
locked/checksummed/drift-checked migrations, persistent file storage, synthetic
container smoke verification and release SBOM/provenance/scanning are included.
The existing SSH/systemd script contracts remain separate from the distribution.

The container release gate exposed an attachment submission race. Composer busy
state now survives live refreshes, preventing the next message from inheriting a
prior in-flight attachment. A held-response browser regression verifies the race.
The build context is verified by exporting Docker's actual view and checking an
allowlist with excluded synthetic sentinels. Directory-level ignore exceptions
were removed so private deployment files cannot enter even an intermediate build
context. Release tar headers omit host user/group metadata.
Final images prune the actual required dependency closure, including optional-peer
tooling left by npm, and remove the base image's package managers. Local Trivy
scans of both application and migrator pass the fixed high/critical gate. The
2,001-write retention test has a targeted integration timeout for hosted runners;
all retention assertions remain intact.

Lifecycle release 0.3.2 builds on the published 0.2.3 container baseline. The
standalone manager adds explicit-version upgrades, private consistent backups,
explicit database/file restoration, schema-checked app rollback, and interrupted
transaction recovery. Release and cache integrity, generation/lineage contracts,
actual schema comparison, image identity, protected secrets, database locks,
clean writer shutdown and durable private transaction records gate activation.
Existing SSH deployment contracts remain separate; native-to-Compose moves use
the authorized migration procedure.

Native release jobs verify the published baseline against candidate image digests
before assembling a release. Synthetic coverage includes retained accounts, bot
authentication, messages, attachments/profile images, unchanged secrets, restart
persistence, backup restoration, compatible rollback, genuine failing Prisma SQL,
health failure recovery, incompatible-generation refusal, browser login and live
browser WebSocket delivery. Public archive/CLI verification repeats after release.
Release artifacts include native lifecycle reports alongside scans and publisher-attested
checksums. Image version reuse is refused; only reviewed upgrade paths are allowed.
The release gate uses isolated browser files for the shared synthetic server and
keeps concurrent two-browser WebSocket coverage. Multi-hash authentication tests
retain real hashing and assertions with targeted hosted integration timeouts.
Backup restoration is proven after deleting a retained post and erasing attachment
and profile files. GitHub release immutability is enabled for new publications.
Restore prepares the configured volume owner and performs clearing/extraction in
one container; new Compose installs disable volume copy-up. This prevents image
UID 1000 from replacing another operator UID while a volume is temporarily empty.
Coverage includes restoring the original baseline template and independent member
and custom-bot credentials that startup cannot recreate from configuration.

Documentation now leads with the public Compose/GHCR distribution and keeps native
operations explicitly separate. Upgrade guidance defines the reviewed source/target
matrix, first lifecycle-manager bootstrap, consistent recovery boundaries and
future policy/test requirements. Maintainer guidance covers public package access,
release artifacts, integrity/attestations, immutable versions and post-publication
verification. Source setup, runtime configuration and seeded bot-token restart
behavior are documented against their actual implementation. Private operational
receipts and verification data remain outside the public documentation.

Release lifecycle coverage follows every declared upgrade source and requires
published 0.3.2 for later releases. Separate disposable stacks verify source CLI
backups/restoration, compatible rollback and retention of original sessions,
accounts/tokens/files plus bot messages and attachments written after upgrading.
The aggregate proof includes every path and is withheld on failure or incomplete
evidence; historical public releases retain their published source policy.
The login-account rate-limit test retains all real password checks and assertions
with a targeted timeout for shared CI runner variance.

Release 0.3.3 declares the reviewed upgrade from published 0.3.2. Versioned
installation and upgrade examples match that path; the historical 0.2.3 → 0.3.2
step remains separate. Native release and public-artifact verification cover both
architectures using disposable synthetic installations and complete lifecycle
proofs, with no operator deployment as part of publication.

The README now leads with the Mattermost-compatible backend and official-client
connection path. Client guidance distinguishes the desktop web shell, native
mobile API coverage and unsupported push/calls/SSO/plugin features. Hermes setup
uses the bundled `mattermost-platform` gateway plugin with explicit human-user
allowlists; an agent installation runbook verifies the public bundle before
one-time setup. Developer setup has its own guide. The documentation accuracy
pass clarifies upload types, public-link denial, audit retention, the unused
legacy server allowlist field and the boundary between source docs and immutable
release artifacts. These documentation changes do not deploy a running service.

Release 0.4.1 declares reviewed upgrades from published 0.3.2 and 0.3.3, each
exercised in its own disposable lifecycle stack. It publishes the browser
contracts, durable bot receipts, scoped identity exchange, isolated restore
sign-in and hardened privacy boundaries made since 0.3.3. Postgres and Redis
digests and the migration set are unchanged. The tagged 0.4.0 candidate failed
the fixed HIGH image scan on apt from the base image and published nothing;
0.4.1 removes apt and its library from the final images, which install no
packages at runtime. Versioned installation and upgrade examples match these
paths; native release and public-artifact verification cover both architectures
with no operator deployment as part of publication.
