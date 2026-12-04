# Open source and container releases

The public repository distributes ChatterMost source under Apache-2.0 and publishes
container images plus installation bundles. `package.json` is intentionally
`private: true`; this project is not published to npm. Preserve `LICENSE`, `NOTICE`
and third-party licenses/inventory. Describe the project as Mattermost-compatible;
protocol identifiers remain intact and compatibility does not imply endorsement
or full feature parity. See [contributing](../CONTRIBUTING.md) and
[publication privacy](../PRIVACY.md).

Documentation on `main` can improve independently of a runtime release. Each
published bundle contains a frozen installation README; editing source docs does
not update an existing release asset or installed image. Keep published releases immutable and
publish a new version only for an intentional distribution change. Client and
Hermes instructions live in the [client guide](clients.md),
[Hermes guide](hermes-compatibility.md) and [agent runbook](../AGENTS.md#installation-runbook-for-agents).

## Unreleased

PostgreSQL startup reads entity history in bounded pages. Large audit histories
no longer overflow the JavaScript call stack. PostgreSQL assembles the legacy
rollback mirror at clean shutdown. Configure a positive interval explicitly to
retain periodic mirroring.

## Changes in 0.13.2

PostgreSQL startup now reads entity history in bounded pages. The rollback mirror is assembled at clean shutdown by default. Set a positive `LEGACY_STATE_MIRROR_SECONDS` to retain periodic mirroring. An additive migration creates the paging index before the application starts.

## Changes in 0.13.0

Released 2026-12-03. **Read the upgrade notes before upgrading:** sign-in limits change
meaning, the File upload switch is enforced, channel names become unique per team and
supervision screens more. A security release with one new supervision option that is off
by default. It adds no migration and no setting, `schema_generation` stays 1, and
`rollback` to 0.12.3, 0.12.2, 0.12.0 or 0.9.0 is compatible: an earlier release ignores
the default-channel mark and finds default channels by name again. 0.13.0 upgrades from
0.12.3, 0.12.2, 0.12.0 and the 0.9.0 stepping stone; installations on 0.11.0 upgrade to
0.12.3 first, installations on 0.10.0 upgrade to 0.12.2 first, and installations on 0.8.0
upgrade to 0.9.0 first. An upgrade from 0.9.0 also takes the 0.10.0, 0.11.0 and 0.12.0
changes, so check `TRUSTED_PROXIES` and free disk first (see the
[0.11.0](#upgrade-notes-for-0110) and [0.12.0 upgrade notes](#upgrade-notes-for-0120)).

- **Security: sign-in throttling can no longer lock an account out.** Every sign-in
  attempt, right or wrong and from any address, was counted against the account before
  the password was checked, so anyone who knew a username (the administrator's is
  set at installation) could keep that account refused with `429` by sending wrong
  passwords. Sign-in now counts failed attempts only and refuses a client address only
  for its own failures: `RATE_LIMIT_LOGIN_ACCOUNT_MAX` (20) failed sign-ins for one
  account from one address in 15 minutes, or `RATE_LIMIT_LOGIN_SOURCE_MAX` (20) failed
  sign-ins from one address in a minute. A successful sign-in clears that address's
  failures for the account. Failures from other addresses never refuse a sign-in: after
  three recent failures for an account, its password checks are spaced by a wait that
  doubles from 0.25 to at most 5 seconds, so the owner signs in after a short wait.
  Guessing is slower than before: one address gets 20 guesses per account per 15
  minutes (20 a minute before), and guesses for one account from many addresses are
  each held back by that spacing, by up to 5 seconds. See the upgrade notes.
- **Security: a post's edit history is for its author and system admins.**
  `GET /api/v4/posts/{post_id}/edit_history` answered any member of the channel, so
  text that an author had edited out stayed readable. Other members now get `403`; the
  author and system admins read it as before.
- **Security: default channels are found by a stored mark, and channel names are unique
  per team.** New accounts, invites and bots joined every active channel named
  `town-square` or `off-topic`, and nothing stopped a second channel from taking one of
  those names, so a member who created a private `off-topic` had newcomers and bots
  added to it. The installation's own Town Square and Off-Topic are now marked and
  found by that mark and their public type. Creating a public or private channel whose
  name (ignoring case) is `town-square`, `off-topic` or the name of another active
  channel in the team is refused with `400` and Mattermost's
  `store.sql_channel.save_channel.exists.app_error`; an archived channel frees its name.
  A lookup by name returns the active channel, preferring the default. See the upgrade
  notes for existing duplicates.
- **Security: the configured bot token is bound to a bot account only, and its name is
  reserved.** At startup the `HERMES_BOT_TOKEN` was bound to whichever account held
  `HERMES_BOT_USERNAME`, including a person who had taken that name before the bot was
  configured; the token then acted as that person. Startup now leaves a person's account
  alone: it logs `hermes_bot_username_taken`, sets up no bot and removes a token binding
  an earlier release made (audit entry `bot.token_binding_removed`). New accounts can no
  longer be named `all`, `channel`, `here` or `system`, and a person cannot sign up or be
  created with the configured bot's name; bots cannot be created with or renamed to the
  four reserved words. Existing accounts keep their names and keep working.
- **Security: the error log names the route, not the request path.** An unexpected
  error (`unhandled_request_error`) logged the request path, which for an incoming
  webhook contains its secret. The `path` field now holds the route pattern, such as
  `/api/v4/webhooks/incoming/:id/:secret`. A webhook whose delivery ever failed with a
  `500` may have its secret in older logs: rotate it if those logs are shared.
- **Security: removal from a team also ends memberships of its archived channels.**
  Removing a member from a team dropped their memberships of the team's active channels
  only, so posts of an archived channel stayed readable to them by ID. All of the
  team's channel memberships now go; direct and group conversations are unaffected.
  Members removed by an earlier release keep such leftover rows until they are added to
  and removed from the team again.
- **Security: supervision screens props, file names and channel text, and sees through
  invisible characters.** Blocked terms were matched against the message text only, as
  typed. A term in a post's props (for example `props.attachments[].text`), in an
  attached file's name, in a channel header or purpose, or broken up with zero-width
  characters or written in full-width letters passed. Screening now covers the message,
  the string values of the props a client sent and the attached file names, on new posts
  and edits, compared after NFKC normalisation and without invisible format characters.
  While pre- or post-moderation is on, a channel name, header or purpose with a blocked
  term is refused with `400`. Modes, stored terms and the audit-only default are
  unchanged; an empty stored term still matches everything.
- **New, off by default: hold every bot post for approval.** With pre-moderation on,
  `PUT /admin/supervision/policy` with `{"agentRestrictions": {"hold_all_posts": true}}`
  holds every post by a bot account until a system admin approves it. Nothing changes
  for agents unless an admin sets it. See the [admin guide](admin-guide.md).
- **Audit entries record the client address; failed sign-ins no longer record the name
  that was tried.** The audit record's `ip` field was always empty. Entries written
  while a request is handled now hold its client address after `TRUSTED_PROXIES`
  resolution (`GET /api/v4/logs`, and `ipAddress` in the security-events export).
  `login.failure` entries for unknown accounts stored the submitted `login_id`, which is
  caller-chosen text and sometimes a password typed into the wrong field; it is no
  longer stored. Entries written by earlier releases are unchanged. See
  [privacy](privacy.md#audit-trail).
- **Native nginx site: `/internal/` is closed and sign-in has a request budget.** The
  rendered site (`deploy/nginx.conf`, native deployment only) answers `404` for
  `/internal/`, limits `POST /api/v4/users/login` to 60 requests a minute per address
  (burst 20, then `429`), and includes a commented example restricting the Prometheus
  and security-events routes to collector addresses. It takes effect at the next native
  deployment. Container installations bring their own proxy: see
  [deployment](deployment.md).
- **Warning for an undeclared reverse proxy.** With `TRUSTED_PROXIES` empty, the first
  request that carries `X-Forwarded-For` logs `forwarded_request_without_trusted_proxies`
  once per process, naming the peer. The header is still ignored; the warning says that
  rate limits and audit addresses are counting the proxy, not its clients.
- **The File upload switch is enforced; agent registry settings are labelled as notes.**
  Several controls in the admin UI were stored and never read. System → **File upload**
  now does what it says: while it is off, `POST /api/v4/files` answers `501` with
  Mattermost's `api.file.attachments.disabled.app_error` for everyone and the built-in
  UI hides the attach control; stored files stay readable. Its stored default is on,
  which is how every installation behaved. The Agents form's "Can post messages", "Can
  attach files", "Can use webhooks", "Allowed users" and "No-memory channels" stay
  unenforced and now say so ("note, not enforced") above and on each control: an agent
  registry entry is not linked to an account, and enforcing values saved while they did
  nothing could stop bots that work today.
- **Security: stored preferences are capped at 1 MiB per account.** An account could
  store about 40 MB of preferences (2,000 entries of 20,000 characters), all held in
  the shared runtime state. A write that would take an account's preferences (category,
  name and value text together) past 1 MiB is refused with `400`; official clients
  store a few kilobytes. An account that already holds more keeps it, and can replace
  or delete entries but not grow.
- **Security: IPv6 clients are budgeted by /64.** The per-address request budgets, the
  WebSocket handshake budget and the per-address open-socket ceiling
  (`WEBSOCKET_MAX_CONNECTIONS_PER_SOURCE`) keyed on the full IPv6 address, so a host
  holding a /64 got a fresh budget for every address it used. They now key on the /64
  network; IPv4 clients are unchanged. Several IPv6 clients in one /64 (one household or
  one host's containers) now share those budgets.
- **Security: the identity provider's key set is read with a size limit.** With Oathweave
  sign-in configured, the verifier fetched `OATHWEAVE_JWKS_URL` and read whatever answered
  there in full, so that endpoint could make the server hold a body of any size.
  `@hivemagnus/hive-common` 0.12.1 (from 0.11.1) reads at most 256 KiB and checks that the
  answer is a key set before using it. A larger or malformed answer refuses the session with
  the same Mattermost-shaped `401` as an unreachable identity provider. A token whose `act`
  (delegation) claim is malformed is refused too; Oathweave never issues one. No setting
  changes, and installations without Oathweave sign-in are unaffected.

### Upgrade notes for 0.13.0

- **Sign-in limits changed meaning; the settings keep their names and defaults.**
  `RATE_LIMIT_LOGIN_ACCOUNT_MAX` was sign-in attempts per account per minute from all
  addresses together; it is now failed sign-ins for one account from one client address
  in 15 minutes. `RATE_LIMIT_LOGIN_SOURCE_MAX` was sign-in requests per address per
  minute; for sign-in it now counts failed attempts only (successful sign-ins no longer
  spend it, and sign-in requests fall under the general 240 a minute per address). It
  is unchanged as the request budget of sign-up, password change and password reset.
  No setting needs to change. A client that retries a wrong password in a loop is
  refused after 20 failures for up to 15 minutes instead of one minute, and a sign-in
  for an account under a guessing attack may take up to 5 seconds longer.
- **Channels that already share a name keep working.** At its first start this release
  marks, for each default name, the oldest public channel with that name in the default
  team (the one the installation created). No channel is renamed, merged or removed, and
  channels that share a name stay reachable by ID. When any exist, startup logs
  `channels_share_a_name` with their IDs (no names). Review those channels: a private
  channel named `off-topic` or `town-square` may hold members who were added to it
  automatically by an earlier release, and invites created before the upgrade still list
  the channels they were created with. Clients that create channels must now pick a name
  that is free in the team; the built-in UI shows the error and keeps the form.
- **If a person holds the bot's name, the bot token stops working until you choose
  another name.** This only affects an installation where `HERMES_BOT_USERNAME` (default
  `hermes`) is the username of a person's account. Look for `hermes_bot_username_taken`
  in the log after the upgrade; if it is there, set `HERMES_BOT_USERNAME` to a free name
  and restart, or create the bot in the admin UI and give Hermes its token. An
  installation whose bot account was created by the server is unaffected.
- **Supervision holds more than before when pre- or post-moderation is on.** Posts whose
  props or attachment names contain a blocked term, or that hide one behind invisible or
  full-width characters, are now held, and members can no longer put a blocked term in a
  channel header or purpose. Installations in the default audit-only mode see no change.
- **Check System → File upload before upgrading.** If it was ever switched off, uploads
  kept working until now and stop with this release. Switch it on to keep them.
- With `ENABLE_DISTRIBUTED_RATE_LIMIT=true` the sign-in counters live in Redis under
  `chattermost:sign-in:*` keys (digests only). Counters of the previous scheme expire on
  their own within a minute.

## Changes in 0.12.3

Released 2026-12-02. A rebuild patch release of 0.12.2 with no behaviour, data, schema
or settings change: it adds no migration, `schema_generation` stays 1, and `rollback` to
0.12.2, 0.12.0, 0.11.0 or 0.9.0 is compatible. 0.12.3 upgrades from 0.12.2, 0.12.0,
0.11.0 and the 0.9.0 stepping stone; installations on 0.10.0 upgrade to 0.12.2 first,
and installations on 0.8.0 upgrade to 0.9.0 first. An upgrade from 0.11.0 or earlier also
takes the 0.12.0 changes, so check free disk first (see the
[0.12.0 upgrade notes](#upgrade-notes-for-0120)).

- **Security: OpenSSL 4.0.4 in the image (CVE-2026-107494, CVE-2026-124709). No behaviour
  change.** Both images build on the shared Node runtime image `26.13.1-2`, which carries
  OpenSSL 4.0.4.

## Changes in 0.12.2

Released 2026-12-02. A security and installation-manager patch release with no data,
schema or settings change: it adds no migration, `schema_generation` stays 1, and
`rollback` to 0.12.0, 0.11.0, 0.10.0 or 0.9.0 is compatible. 0.12.2 upgrades from
0.12.0, 0.11.0, 0.10.0 and the 0.9.0 stepping stone; installations on 0.8.0 upgrade to
0.9.0 first. An upgrade from 0.11.0 or earlier also takes the 0.12.0 changes, so check
free disk first (see the [0.12.0 upgrade notes](#upgrade-notes-for-0120)).

- **Security: ws 8.23.0 (CVE-2026-140009).** Earlier `ws` releases (8.21.0 shipped
  in 0.12.0) sent automatic pong responses without a bound, so a client could exhaust
  the server's memory. The WebSocket bridge and both images now use `ws` 8.23.0.
- **A new installation starts.** The 0.12.0 manager's `start` reads the selected
  release's verification receipt, which `setup` never writes, so the first `start` of an
  installation set up from the 0.12.0 bundle stopped with `Protected file must be a
  regular mode-600 file: .verified.json`. The first `start` now verifies the setup copy
  against the published release, as `upgrade` and `backup` do, and later starts use the
  receipt. Upgraded installations were not affected. An installation set up from 0.12.0
  that never started holds no data: remove it (`docker compose down --volumes` with its
  project) and set it up again from the 0.12.2 bundle.
- Development tooling only (not in the images): `minimatch` 11.0.9 and
  `cross-spawn` 7.1.2, clearing dependency audit findings in the lint toolchain.

The `v0.12.1` tag exists but 0.12.1 was never published: its release run's published
0.12.0 baseline proof hit the new-installation `start` failure above, before any
multi-platform image, bundle or GitHub release was published. Its candidate
architecture tags are not a release. It is not an installation or upgrade source.
Release 0.12.2 contains its changes.

## Changes in 0.12.0

Released 2026-11-29. **Check free disk before upgrading:** at its first start
0.12.0 moves the message history into per-entity rows and keeps the old document
as a mirror, so the database grows by about the size of its current state (see
the upgrade notes). 0.12.0 upgrades from 0.11.0, 0.10.0 and the 0.9.0 stepping
stone; installations on 0.8.0 upgrade to 0.9.0 first. It adds the expansion-only
migration `202611280000_runtime_entity`; `schema_generation` stays 1, so
`rollback` to 0.11.0, 0.10.0 or 0.9.0 is compatible.

- **Unread and mention counts per member.** Each published post now updates the
  channel members' read state the way Mattermost does: the author has read the
  channel up to their own post (webhook posts stay unread for the webhook owner),
  and every other member of a direct or group conversation, each member named
  with `@username`, and everyone for `@channel`, `@all` or `@here` (unless their
  channel `ignore_channel_mentions` is `on`) gains a mention; a webhook post can
  mention its owner, and mentions inside code spans and fences do not count.
  Viewing a channel clears both, as before. A post held or quarantined by
  supervision is no longer added to the channel's `total_msg_count` (members who
  cannot see it no longer see it as unread) and counts no mention; it joins the
  count when a moderator approves it. The
  `posted` WebSocket event carries the Mattermost `mentions` field (a JSON array
  of the mentioned member IDs) when anyone is mentioned. Counting starts with
  this release: mentions made earlier are not counted, and members who never
  viewed a channel through a client that marks it viewed see its whole history
  as unread until they open it.
- **Browser contract exports channel read state.** `src/shared/browser-chat.ts`
  and `docs/openapi-browser.json` now include
  `GET /api/v4/users/me/teams/{team_id}/channels/members` (the signed-in member's
  `msg_count`, `mention_count` and `last_viewed_at` per channel; unread messages
  are the channel's `total_msg_count` minus `msg_count`), so the UI can show
  unread badges. The route itself is unchanged. The client config
  (`GET /api/v4/config/client`, also in the browser contract) now sends
  `ChannelReadState: "mentions-v1"`; the UI shows badges only when it is present,
  so it shows none against an earlier server.
- **History in per-entity rows (Postgres).** Posts, edit history, reactions, file
  records, audit and supervision events move from the single `RuntimeState`
  document into one `RuntimeEntity` row each (expansion-only migration
  `202611280000_runtime_entity`; `schema_generation` stays 1). Writes copy and store
  only the elements and fields they change, in one transaction: with 100,000 posts
  a post write stores two rows and about 1 KB instead of the whole history (a CI
  load test bounds rows, bytes and median duration). The first start migrates in
  one transaction and keeps the `default` document as a mirror, rewritten at clean
  shutdown and every `LEGACY_STATE_MIRROR_SECONDS` (default 300), so `rollback` to
  0.9.0-0.11.0 keeps the messages written since the upgrade. A start after an
  earlier release wrote `default` migrates from it again. See the
  [upgrade notes](upgrading.md#upgrading-to-0120-moves-history-into-per-entity-rows).
  The release lifecycle proof exercises this path (migration, rollback with
  post-upgrade writes, re-upgrade, restore) on both architectures.
- **Manager: `start` after a rollback.** When the recorded schema is newer than the
  selected release's own (a rollback across a release that added a migration), `start`
  validates it with the newest verified validator instead of running the selected
  release's migrator, which refuses a lineage it does not know. The lifecycle proof
  gains `start_after_rollback`.

### Upgrade notes for 0.12.0

- **Check free disk before upgrading.** At its first start 0.12.0 copies the
  history out of the `default` document into rows, in one transaction, before it
  reports ready, and leaves `default` in place as a mirror. Keep at least twice the
  size of the backup's `database.dump` free, plus the usual backup space. Startup
  takes longer on a large installation (about 10 seconds for 100,000 posts on a CI
  runner); an interrupted first start keeps nothing and migrates again next time.
- **Rollback keeps new messages.** `rollback` drains the application, which writes
  the mirror, so 0.11.0, 0.10.0 or 0.9.0 starts with everything written since the
  upgrade. If 0.12.0 had not stopped cleanly the rollback stops and the manager
  restarts 0.12.0; run `rollback` again once `status` shows it ready. After a
  rollback, `start` uses the installed 0.12.0 manager's validator. Leave
  `LEGACY_STATE_MIRROR_SECONDS` at its default (300) unless the periodic rewrite
  costs too much. See the
  [upgrade guide](upgrading.md#upgrading-to-0120-moves-history-into-per-entity-rows).
- **Unread counts start with this release.** Mentions made earlier are not
  counted, and members who never viewed a channel through a client that marks it
  viewed see its whole history as unread until they open it.
- **Upgrade from 0.11.0, 0.10.0 or 0.9.0.** Installations on 0.8.0 upgrade to the
  0.9.0 stepping stone first. An upgrade from 0.10.0 or 0.9.0 also takes the 0.11.0
  changes (check `TRUSTED_PROXIES` first), and one from 0.9.0 the 0.10.0 changes
  (scrypt for new password hashes); read their upgrade notes below.
- No settings change is required.

## Changes in 0.11.0

Released 2026-11-28. **Check `TRUSTED_PROXIES` before upgrading:** an entry
with an empty prefix such as `192.0.2.0/` used to trust every address and now
stops startup (see the upgrade notes). 0.11.0 upgrades from 0.10.0 and from the
0.9.0 stepping stone; installations on 0.8.0 upgrade to 0.9.0 first. No database
migration was added and the stored layout is unchanged.

- **Rate limiting runs on HiveCommon `/rate-limit`** (`@hivemagnus/hive-common`
  0.11.1). The budgets, environment variables, routes and the 429 body clients
  read (`api.context.rate_limit.app_error` with `Retry-After`) are unchanged.
  Redis counters (`ENABLE_DISTRIBUTED_RATE_LIMIT=true`) keep their fixed one-minute
  window and key names. Without Redis, each budget is now a token bucket: the same
  number per minute, refilled continuously instead of all at once when the minute
  ends, so `Retry-After` is the wait for the next request rather than for the
  window to end. `RATE_LIMIT_MAX_KEYS` now bounds each budget's local keys
  (general, sign-in, per account, uploads, WebSocket handshakes) instead of all
  of them together.
- **Stricter `TRUSTED_PROXIES` parsing.** An entry with an empty prefix
  (`192.0.2.0/`) used to parse as `/0` and trust every address; it now stops
  startup with an `Invalid TRUSTED_PROXIES entry` error. Entries may also be
  separated by spaces and may use the presets `loopback`, `private` and
  `linklocal`. Check the value before upgrading if it was hand-edited.
- **Forged forwarding entries no longer merge clients.** Behind a trusted proxy,
  `X-Forwarded-For` is read from the right only as far as the first untrusted
  address. A client-written entry further left that is not an address (or more
  than 32 hops) used to attribute the request to the proxy itself, sharing one
  budget among every client behind it; such a request is now attributed to the
  client the proxy reported. IPv6 addresses are counted in their canonical form.
- **One rate-limit middleware.** It now picks the sign-in or the
  general budget per request and answers a refusal with the Mattermost 429 body
  itself; status, body, `Retry-After` and the other headers are byte for byte the
  same, no `RateLimit-*` headers are sent, and refusals still count in the
  `errors` metric. The `local_evictions` abuse-control counter now reports the
  keys HiveCommon's limiter actually dropped to stay within `RATE_LIMIT_MAX_KEYS`.
  It used to also count a request for a held key whose budget had fully refilled,
  so on a busy instance at capacity it may read lower than before.

### Upgrade notes for 0.11.0

- **Check `TRUSTED_PROXIES` before upgrading.** In a Compose installation it is
  in `secrets/runtime.env` (written by `setup --trusted-proxies`); natively, in
  the protected `.env`. An entry with an empty prefix, such as `192.0.2.0/`, was
  read as `/0` and trusted every address, so any client could set its own
  rate-limit source address with `X-Forwarded-For`. 0.11.0 stops startup with
  `Invalid TRUSTED_PROXIES entry` instead. A Compose upgrade with such an entry
  fails its readiness check and the manager restarts the previous release.
  Correct the entry to the intended prefix (for example `192.0.2.0/24`, keeping
  the file's mode 600) before upgrading, or after a failed attempt, and run the
  upgrade again. Other malformed entries were already refused.
- **Without Redis, rate-limit budgets refill continuously.** Each budget allows
  the same number of requests per minute, but a client that used it up can send
  again as soon as one request's worth has refilled, and `Retry-After` reports
  that shorter wait. `RATE_LIMIT_MAX_KEYS` now applies to each budget on its own,
  so more local keys can be held in total than the setting; lower it if memory
  matters more than per-client accuracy.
  Installations with `ENABLE_DISTRIBUTED_RATE_LIMIT=true` keep the fixed
  one-minute Redis window and key names.
- The `local_evictions` abuse-control counter may read lower than before on a
  busy instance at capacity; it now counts only keys actually dropped.
- **Upgrade from 0.10.0 or 0.9.0.** Installations on 0.8.0 upgrade to the 0.9.0
  stepping stone first. An upgrade from 0.9.0 also takes the 0.10.0 changes
  (scrypt for new password hashes; read its upgrade notes below).
- No database migration and no settings change are required, so the manager's
  `rollback` to the previous release (0.10.0 or 0.9.0) is a compatible rollback.

## Changes in 0.10.0

Released 2026-11-26. **Read the upgrade notes before upgrading:** new password
hashes are scrypt, so roll back only to 0.9.x. 0.10.0 upgrades only from the
0.9.0 stepping stone; installations on 0.8.0 upgrade to 0.9.0 first. No database
migration was added and the stored layout is unchanged.

- **scrypt is the default password hashing** (`PASSWORD_HASHING=scrypt`). New
  and changed passwords are hashed with scrypt on the threadpool, so a burst of
  sign-ins no longer delays chat. Existing bcrypt passwords keep working: both
  formats always verify, and each bcrypt hash is replaced with scrypt at that
  account's next successful sign-in. No one is asked to reset a password.
  `PASSWORD_HASHING=bcrypt` keeps the earlier behaviour. See
  [deployment](deployment.md).
- **0.9.0 is a stepping stone.** Releases after it upgrade from 0.9.0 and at
  most three newer releases; 0.8.0 installations upgrade to 0.9.0 first.
- **Deleting a thread's root deletes its replies**, as upstream does. When the
  root's author or an admin deletes it, every reply in the thread is deleted too,
  including replies by other people. Their attachments follow the usual
  deleted-attachment flow, clients receive `post_deleted` for each reply, and
  the `post.deleted` audit entry records `deleted_replies`. The native web UI
  asks before deleting a root that has replies. `post_deleted` events now also
  carry the deleted `post` (redacted), like retention purges.
- Dependabot opens one grouped weekly pull request for `@hivemagnus/*` package
  updates (a stray copy of the old configuration was removed first). Repository
  configuration only; nothing changes in the images or the bundle.

### Upgrade notes for 0.10.0

- **Roll back only to 0.9.x.** 0.9.0 is the first release that verifies scrypt
  hashes. After this release rehashes an account at sign-in, a release before
  0.9.0 cannot verify that password and the account cannot sign in with it until
  an admin resets it (Oathweave sign-in is unaffected). Releases after 0.9.0
  therefore upgrade only from 0.9.0 or newer, so the manager's `rollback` lands on
  0.9.x. Native installations must not roll back past 0.9.0 either; if one still
  needs that option, set `PASSWORD_HASHING=bcrypt` before upgrading (hashes that
  are already scrypt stay scrypt).
- **`PASSWORD_HASHING=bcrypt` keeps the old behaviour**: new hashes stay bcrypt
  and nothing is rehashed. Both formats verify in either mode.
- **Upgrade from 0.9.0 only.** Installations on 0.8.0 upgrade to the 0.9.0
  stepping stone first (read its upgrade notes below), then to 0.10.0.
- Deleting a thread root now removes the whole thread. Before, replies stayed
  visible under a deleted root. Replies deleted this way are kept as deletion
  tombstones like any other deleted post, so their text is not lost to moderation
  review until `DELETED_POST_PURGE_DAYS` clears it; threads deleted before the
  upgrade are not changed.
- No database migration and no settings change are required.

## Changes in 0.9.0

Released 2026-11-26. **Read the upgrade notes before upgrading:** the first
sweep after the upgrade permanently removes attachment files of posts deleted
earlier and old unattached uploads. 0.9.0 upgrades only from the 0.8.0 stepping
stone; installations on 0.3.2 to 0.7.2 upgrade to 0.8.0 first. No database
migration was added and the stored layout is unchanged.

- **Mattermost import works on real bulk exports.** Posts keep their export
  author and timestamp, replies stay in their threads, reactions and direct
  messages are imported, and the helper sends the export in batches that are
  each applied in one write. Rerunning after a failure resumes without
  duplicates. See [import](admin-guide.md#import).
- **Webhook lifecycle.** Incoming webhooks can be listed, disabled, rotated and
  deleted, and every change is audited. Creating one now requires an active
  channel that includes the creator.
- **Outgoing webhooks** (off by default, `ENABLE_OUTGOING_WEBHOOKS`): trigger
  words in public channels are sent to an external URL and a JSON reply is
  posted back. Callbacks to internal addresses need
  `OUTGOING_WEBHOOK_ALLOWED_HOSTS`. See [webhooks](admin-guide.md#webhooks).
- **Cheaper writes on large installations.** A write copies and stores only the
  parts of the state it changes, so most writes (sign-ins, statuses, read
  markers, audit entries) no longer slow down as message history grows. The
  stored layout is unchanged; no migration. The JSON store file is written
  without indentation. See [storage scaling](development.md#storage-scaling).
- **Prometheus metrics** at `GET /api/v4/metrics/prometheus`, for admins or a
  scraper token (`METRICS_TOKEN_SHA256`). See [deployment](deployment.md).
- **Readiness checks the store.** `/health/ready` answers 503 while persistence
  is on hold or Postgres does not answer, and the container health check now
  calls it instead of `/api/v4/system/ping`.
- **Deleted attachments and abandoned uploads are removed.** Deleting a post
  deletes its attachment files, and uploads that no post references are removed
  after a week (`ORPHAN_UPLOAD_GRACE_HOURS`). `DELETED_POST_PURGE_DAYS` can also
  clear the text of long-deleted posts (off by default). See
  [message retention](privacy.md#message-retention).
- **Per-user export and erase** for admins. See
  [per-user export and erase](privacy.md#per-user-export-and-erase).
- **HiveCommon 0.7.** Concurrent `/health/ready` requests share one readiness
  run, and the Oathweave userinfo answer is read with a size limit. Bot posts record a valid `x-hive-execution` context as
  `props.hive_execution` (see [execution attribution](hermes-compatibility.md#execution-attribution)),
  and Oathweave JWKS/userinfo reads are retried briefly after transient failures.
- **Optional scrypt password hashing** (`PASSWORD_HASHING=scrypt`) runs on the
  threadpool and migrates bcrypt hashes at sign-in. The default stays bcrypt;
  read [deployment](deployment.md) before switching.
- **Only system admins can set channel retention limits.** In 0.8.0 a channel
  admin, including any user who created a channel, could set `retention_days`
  through the channel patch API and so permanently delete other members'
  posts. Changes are now audited as `channel.retention_changed`.
- **Retention purges whole threads.** A thread is purged when its newest post
  is older than the limit, so replies are no longer left without their root,
  and clients receive `post_deleted` for purged posts.
- `since=` post listings keep the most recent changes when more than 1,000
  posts changed.
- **Post lists are newest first**, matching upstream: `order` in channel
  history, thread, search, pinned and flagged responses now lists the newest
  post first, and channel history pages carry `next_post_id`/`prev_post_id`
  cursors. See [compatibility](compatibility.md#mobile-and-proxy-notes).
- **0.8.0 is a stepping stone.** Releases after it accept upgrades from 0.8.0
  and at most three newer releases, which keeps the tested upgrade matrix small.
- **Mobile background push** through an operator-configured push proxy
  (`PUSH_NOTIFICATION_SERVER`, off by default). Notifications show the sender
  and channel unless `PUSH_NOTIFICATION_CONTENTS=full`. See
  [mobile push](clients.md#mobile-push).

### Upgrade notes for 0.9.0

> **Warning: the first sweep after upgrading (about a minute after startup)
> permanently removes attachment files of posts deleted earlier, and uploads
> older than a week that no post references.** Set `ORPHAN_UPLOAD_GRACE_HOURS=0`
> before upgrading to keep both. Attachments of posts deleted after the upgrade
> are removed at the next sweep whatever the setting; take a backup first if you
> may need any of them. Rolling back does not bring removed files back.

- **Upgrade from 0.8.0 only.** Installations on 0.3.2 to 0.7.2 upgrade to the
  0.8.0 stepping stone first (read its upgrade notes below), then to 0.9.0. See
  [upgrade paths](upgrading.md#supported-paths).
- **Post `order` is newest first** in channel history, thread, search, pinned
  and flagged responses. Integrations that read `order` as oldest first must
  sort by `create_at` (the native web UI and HiveXUI already do). `before`/`after`
  requests now honour `page` relative to the pivot.
- **The container health check is now a readiness check.** It calls
  `/health/ready`, so a container whose database stops answering, or whose
  persistence is on hold, is reported unhealthy instead of healthy.
  `/api/v4/system/ping` is unchanged.
- **The import helper no longer accepts `--token`.** Set
  `CHATTERMOST_IMPORT_TOKEN` or pass `--token-file PATH` (mode 600).
- `POST /api/v4/import/mattermost` reuses an existing channel with the same name
  in the team instead of creating a second one, and accepts requests up to
  16 MiB. Its response keeps the earlier fields and adds per-batch counts.
- `POST /api/v4/webhooks/incoming` now rejects a missing or archived channel and
  a channel the creating admin is not a member of. Existing webhooks keep working.
- Only system admins can set channel retention limits. Check
  `channel.retention_purged` audit entries and channel limits on 0.8.0
  installations: a limit set by a non-admin through the patch API stays in
  place after the upgrade until a system admin changes it.
- Threads with recent replies are now kept whole, so their older posts are
  purged later than in 0.8.0.

**Migrations and rollback.** 0.9.0 adds no Prisma migration and does not change
the stored layout, so the manager's `rollback` to 0.8.0 is a compatible
rollback. Removed attachment files and purged posts are not restored by it. If
you switch to `PASSWORD_HASHING=scrypt`, accounts whose hash was replaced cannot
sign in with a password on 0.8.0 until it is reset; keep the bcrypt default
until a rollback is no longer planned (see [deployment](deployment.md)).

## Changes in 0.8.0

Channel retention limits are now enforced, which permanently deletes data on
upgraded installations that have a limit set. **Read the upgrade notes before
upgrading.** No database migration was added. 0.7.2 is an additional reviewed
upgrade source.

### Upgrade notes for 0.8.0

> **Warning: channels with a retention limit lose older posts and files within
> about an hour of upgrading.** Earlier releases saved the channel Policy form's
> **Retention days** value but never applied it. On its first start, 0.8.0 moves
> every such saved value onto the channel, where it is enforced, and also enforces
> any `retention_days` set through the channel patch or import APIs. The first
> purge runs one minute after startup and then hourly. It permanently deletes
> every post older than the limit in that channel, with its edit history,
> reactions and attachment files, plus older uploads no kept post references.
> Rolling back does not bring them back; only a backup taken before the upgrade does.

Before upgrading, list the channels that will be purged. For a Compose
installation (substitute your installation directory):

```bash
cd /srv/chattermost
sudo docker compose --project-name "$(sudo python3 -c 'import json; print(json.load(open("installation.json"))["project"])')" \
  --env-file compose.env -f compose.yaml exec -T postgres psql -X -U chattermost_app -d chattermost -c \
  "SELECT c->>'id' AS channel_id, c->>'name' AS channel, c->'retentionDays' AS api_limit, c->'agentPolicy'->'retention_days' AS form_limit FROM \"RuntimeState\", jsonb_array_elements(\"value\"->'channels') AS c WHERE \"key\" = 'default' AND (c->'retentionDays' <> 'null'::jsonb OR c->'agentPolicy' ? 'retention_days')"
```

A native installation runs the same `SELECT` with `psql` against its database.
No rows means nothing will be purged. For each listed channel you want to keep in
full, clear the limit while still on the old release:

- `form_limit` set: as a system admin in the web UI, open the channel's Policy
  panel, empty **Retention days** and save. The old release replaces the stored
  policy, so the value is removed.
- `api_limit` set: as a system admin, send
  `PUT /api/v4/channels/CHANNEL_ID/patch` with the body `{"retention_days": null}`.

Run the query again to confirm, then take the backup the upgrade procedure
requires. Limits you keep take effect after the upgrade; each purge is recorded
as a `channel.retention_purged` audit entry with counts. After the upgrade, the
Policy panel shows and edits the enforced limit; leave it empty to keep posts
indefinitely.

### Other changes in 0.8.0

- The channel Policy form now saves **Retention days** on the channel (1 to 36,500 days, or empty to keep everything), and `GET /api/v4/channels/CHANNEL_ID/agent-policy` reports the enforced limit. The import API accepts at most 36,500 days.
- `GET /api/v4/channels/CHANNEL_ID/posts?since=` returns every post created, edited or deleted after the timestamp (newest first, up to 1,000), with deleted posts as redacted tombstones, instead of one page of live posts. Deleting a post also advances its `update_at`, so reconnecting clients drop it.
- Post search returns the newest 100 matches instead of the oldest.
- The agent policy simulator reports the rules ChatterMost enforces (the channel exists and is not archived, the posting account is an active member), with reasons, the members who would see the post, the supervision mode and the channel's retention limit, instead of always answering "allowed". Agent registry permissions, routing, memory flags and allowlists are recorded but not enforced.

## Changes in 0.7.2

Security update for the migrator image. No database migration was added. 0.7.1 is
an additional reviewed upgrade source.

- Force `effect` to 3.22.1 with an npm override, fixing CVE-2026-121707 (regular expression denial of service in `Schema.TemplateLiteral`). `prisma` 6.19.3 pins `effect` 3.21.0 through `@prisma/config`, and no Prisma 6 release raises it. Its only consumer is the Prisma CLI's configuration loader in the migrator image, which runs migrations from files shipped in that image and handles no requests. The application image did not contain the affected package; it is rebuilt as 0.7.2 with unchanged behavior.

## Changes in 0.7.1

Security hardening for installations reachable from the Internet. No database
migration was added. 0.7.0 is an additional reviewed upgrade source.

- Reaction names are validated. A name containing path or query characters could make the native web client send a different `DELETE` request than the one shown when another member clicked the reaction. The client also encodes the name and post ID in that request path.
- Sign-up checks the invite before hashing the password, and sign-up, password change and password reset share the per-address sign-in budget (`RATE_LIMIT_LOGIN_SOURCE_MAX`). Password hashing runs a few at a time with a short queue; beyond that the request gets `429` instead of delaying every other request.
- WebSocket upgrades are budgeted: 120 handshakes per minute per address, `WEBSOCKET_MAX_CONNECTIONS` (2000) open sockets, `WEBSOCKET_MAX_CONNECTIONS_PER_SOURCE` (200) per address, and at most 20 sockets per address (500 overall) that have not signed in. A socket is closed after 200 frames in 10 seconds, or 10 frames before signing in. Addresses come from the same trusted-proxy resolution as HTTP requests, so a proxy in front of the WebSocket path must set `X-Forwarded-For`.
- Every member-writable stored field has a size limit (profile fields, channel name, header and purpose, preferences, post props, notification settings, device ID, search terms), ID lists are capped at 1000 and direct conversations at 8 people. An account stores at most 2000 preferences and uploads at most 60 files a minute. Invite and account roles accept only `system_user` and `system_admin`.
- Editing an approved post is screened like a new post, so an edit cannot introduce held text.
- The Content Security Policy no longer allows inline styles or connections to other hosts, and adds `object-src 'none'`, `base-uri 'none'` and `form-action 'self'`. File links open with `rel="noopener noreferrer"`.
- Native deployment binds the application to `127.0.0.1` (override with `CHAT_SERVER_BIND_HOST`). The nginx template forwards the client address on the WebSocket path, hides its version, and limits one address to 200 concurrent requests. `scripts/backup.sh` redacts credentials inside URLs, and the SSH bootstrap no longer passes a password as a command argument.
- Release and CI workflows pin every third-party action to a commit.

## Changes in 0.7.0

- Add optional loopback-only Hive administrator provisioning on the running TLS server, using a separate purpose secret. Exact identity/native ID binding and permanent receipts make account creation atomic and unchanged retries safe. Existing accounts, messages and sessions are preserved; no Oathweave link is inferred. Authoritative lowercase usernames retain leading underscores and hyphens; receipt reads also bind the currently configured issuer, and forwarding/browser headers cannot confer maintenance authority. No SQL migration is needed. JSON stores flush the staged file and parent directory before acknowledging writes. POST acknowledges only after its audit outbox has been published; GET proves durable account ownership/audit intent without claiming publication; a publication failure keeps the original account and receipt for an exact retry. A persistence error holds subsequent reads/writes and shutdown flushing until retained storage is reviewed, preventing stale state from overwriting an uncertain commit. The reviewed upgrade sources retain every prior path and add 0.6.4.

- The upgrade-lifecycle proof now runs in its own `lifecycle` job per architecture, with a read-only token (`contents: read`) and no registry login. It pulls the candidate images anonymously from the public packages, after checking that each `VERSION-ARCH` tag still resolves to the digest the `native` job pushed. Publishing waits for both lifecycle jobs.
- The lifecycle tests no longer receive a GitHub token. A separate step fetches the release metadata of each declared upgrade source once, with the job's read-only token, and the tests answer the manager's release metadata reads from those files; any other GitHub API read fails the run instead of spending the anonymous budget. The tests also remove GitHub credentials from their environment before starting docker, Compose, the application or the browser. Asset downloads and registry pulls stay anonymous, and the public verification workflow is unchanged.
- The published-version check runs in a read-only `preflight` job instead of the package-writing `native` job, and no workflow keeps its checkout token in the Git configuration.

## Changes in 0.6.4

- Update `@hivemagnus/hive-common` to 0.5.0. Oathweave tokens are verified with the same rules; a token without a `roles` array is now refused before the online session check, so it no longer costs a userinfo request.
- `GET /health/live` and `GET /health/ready` now carry `X-Request-Id`, like every other response.
- The response security headers and the Security Fusion service credential check use the shared helpers; their values and results are unchanged.
- No database migration was added. 0.6.1 is an additional reviewed upgrade source.
- Release lifecycle tests also authenticate the GitHub release metadata reads of the manager commands they start, with the workflow token. The manager code is unchanged; asset downloads and registry pulls remain anonymous, and the public verification workflow still runs the manager without a token.

The `v0.6.2` and `v0.6.3` tags exist but neither version was published: each
release run hit the anonymous GitHub API rate limit during an upgrade-path proof
on the AMD64 runner (the candidate manager's backup step), before any
multi-platform image, bundle or GitHub release was published. ARM64 passed every
declared source for 0.6.2. Their candidate architecture tags are not releases, and
neither version is an installation or upgrade source. Release 0.6.4 contains the
same application changes.

## Changes in 0.6.1

- A WebSocket connection no longer outlives its credential. Each connection is re-checked before every delivery and client action, and is closed on sign-out, session revocation or expiry, account deactivation and bot token rotation. A socket that has not authenticated within 30 seconds is closed.
- Direct and group channels can only be created through the direct message endpoints, and team channels require an existing team, so a conversation cannot be joined in advance.
- Deleting a channel requires a channel manager; direct conversations cannot be deleted.
- Held and deleted posts are hidden on every post, thread, pin, reaction, edit history and file route, and held posts are announced only to their author and system admins.
- Posting or uploading to an archived channel stores nothing.
- Team details and rosters require team membership or a system admin.
- Expired and revoked sessions are dropped when a new session is created.
- No database migration was added. 0.5.2 is an additional reviewed upgrade source.

The `v0.6.0` tag exists but 0.6.0 was never published: its release run hit the
anonymous GitHub API rate limit during an upgrade-path proof on the AMD64 runner,
before any multi-platform image, bundle or GitHub release was published. Its
candidate architecture tags are not a release. It is not an installation or upgrade
source. Release 0.6.1 contains the same application changes.

## Changes in 0.5.2

- Update `@hono/node-server` to 2.1.8 for GHSA-qv5m-9pm6-hqp3 and GHSA-jpvv-r467-5p4w.
- No database migration was added. 0.5.1 is an additional reviewed upgrade source.

## Changes in 0.5.1

- Verify Oathweave tokens with the suite's shared verifier from `@hivemagnus/hive-common`, keeping ChatterMost's existing rules: user tokens only, RS256, exact `chattermost` audience, no clock tolerance, a required `roles` array, an exact `chattermost:session` permission and an online userinfo check on every validation. Refusals remain Mattermost-shaped 401 responses.
- Add `GET /health/live` and `GET /health/ready` in the suite health format. `/api/v4/system/ping` remains the Mattermost-compatible probe used by native clients and the container health check.
- Every response carries a freshly generated `X-Request-Id`. Inbound `x-request-id`, `x-hive-request-id`, `x-correlation-id` and `traceparent` headers are ignored, so callers cannot choose request IDs. The same ID appears in Mattermost error bodies and request error logs.
- No database migration was added. 0.4.5 is an additional reviewed upgrade source.
- Release lifecycle tests authenticate their GitHub release metadata reads with the workflow token, so a release with many declared upgrade sources stays within the GitHub API budget. Asset downloads, registry pulls and the installation manager remain anonymous, and the public verification workflow is unchanged.

The `v0.5.0` tag exists but 0.5.0 was never published: its release run exhausted the
anonymous GitHub API budget during the last upgrade-path proof, before any multi-platform
image, bundle or GitHub release was published. Its candidate architecture tags are not a
release. It is not an installation or upgrade source. Release 0.5.1 contains the same
application changes.

## Changes in 0.4.5

- Build and run CI with pinned Node.js 24.22.3 and require patched Node.js 24/26 versions, including before native deployment migration or activation. Node.js 22 is no longer accepted because this release validates the patched 24/26 runtime lines.
- Upgrade Hono to 4.13.18 for bounded memory when request bodies arrive in tiny chunks (GHSA-39q9-qp46-w8xg). JSON and multipart body limits retain their existing response shapes.

## Changes in 0.4.1

The `v0.4.0` tag exists but 0.4.0 was never published: its release run failed the
fixed HIGH image scan (apt in the base image) before pushing any image or release.
It is not an installation or upgrade source. Release 0.4.1 removes apt and its
library from the runtime and migrator images; nothing installs packages at runtime.

Release 0.4.1 publishes the source changes made since 0.3.3. The API exports
browser-safe administration contracts independently of its server implementation.
Caller-selected bot operation IDs bind credential mutations to an administrator
and exact inputs. Durable, non-secret receipts survive audit
outbox compaction and restoration; duplicate requests refuse a second mutation.
Native clients that omit operation IDs keep their existing protocol. Browser bot
creation uses an explicit create-only precondition, and token rotation remains a
separate confirmed action. Browser conversation schemas and reviewed immutable
snapshots cover the native routes used by shared browser applications. Scoped
identity exchange, volatile sign-in for isolated restore rehearsals, hardened
authentication/channel privacy boundaries and protected Compose secret-file
writes are included. Clients can no longer mark their own posts as webhook
messages. Postgres and Redis image digests are unchanged from 0.3.3, and no
database migration was added. Publication does not alter an installed release.

## Public distribution contract

| Artifact | Meaning |
| --- | --- |
| `ghcr.io/cheftaco/chattermost:0.13.2` | Multi-architecture application image |
| `ghcr.io/cheftaco/chattermost-migrator:0.13.2` | Matching one-off migrator |
| `VERSION-amd64`, `VERSION-arm64` image tags | Native build outputs; may exist before all release checks finish |
| `chattermost-VERSION.tar.gz` | Allowlisted bundle: manager, Compose, manifest, installation README, Apache license and notice |
| `release.json` | Exact app/migrator/infrastructure digests, source revision, schema/lineage, platforms and permitted upgrade sources |
| `SHA256SUMS` | Hashes of the bundle, standalone manager/Compose/manifest, scan reports and lifecycle reports |
| `scan-*.json`, `lifecycle-proof-*.json` | Filtered vulnerability findings and sanitized native lifecycle evidence |

Install a completed [GitHub release](https://github.com/ChefTaco/ChatterMost/releases),
not a candidate architecture tag. The latest lifecycle release is 0.13.2;
0.12.3, 0.12.2, 0.12.0 and 0.9.0, the stepping stone, are its tested upgrade sources. The application has one writer
and local WebSocket fanout. Both supported Linux architectures execute on native
CI runners; there is no claim of emulated execution as native proof.

Public GHCR pulls need no login. Package visibility is configured separately from
repository visibility, and newly created packages can default to private. Confirm
both image packages are public and associated with this repository: the release
lifecycle job pulls the candidate images without logging in. Actions uses
`GITHUB_TOKEN` with package-write permission only in the jobs that push images or
publish the release; avoid adding a personal token to installation instructions. See [GitHub's registry documentation](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-container-registry).

Version tags are guarded against reuse by the workflow; installed images are
pinned by digest. This is distinct from GitHub release immutability. Keep immutable
releases enabled, finish assets before publication, and never edit/recreate an
already published release. Enabling immutability affects future releases, not older
ones retroactively. See [GitHub's immutability documentation](https://docs.github.com/en/code-security/how-tos/secure-your-supply-chain/establish-provenance-and-integrity/prevent-release-changes).

## Prepare a new version and its upgrade paths

1. Review code, migrations, dependency/license changes and the complete reachable
   history of every ref to publish. Stage explicit files, review author metadata,
   and run all [contribution gates](../CONTRIBUTING.md). Do not include private
   history, environments, SSH pins, runtime data, screenshots, backups or receipts.
2. Update the root version in `package.json`, the corresponding root entries in
   `package-lock.json`, and `distribution/release-policy.json` together. Do not
   globally replace matching dependency versions in the lockfile. Update the
   installation examples, supported-path matrix and bundled README for the
   intended release, then confirm their published links after publication.
3. List only reviewed and actually tested source releases in `upgrade_from`.
   Every release must permit the newest stepping stone before it (0.3.2, then
   0.8.0, then 0.9.0; see `STEPPING_STONES` in `tests/container/lifecycle.py`).
   Releases after a later stone list it and at most three newer sources and
   nothing older, so each release tests at most four paths; older installations
   upgrade to the stone first. 0.9.0 is a stone because it is the first release
   that verifies scrypt password hashes: later releases write scrypt by default,
   so their `rollback` must land on 0.9.0 or newer. When the list would grow past four, designate a new stepping stone
   that accepts everything since the previous one. Preserve migration SQL already applied in released installations;
   add new expansion-only migrations and review generation/compatibility ranges.
   Do not broaden compatibility or allowlists to bypass a failing check.
4. Validate the candidate policy with `python3 tests/container/lifecycle.py VERSION --plan`.
   The runner exercises **each** `upgrade_from` entry, in separate disposable stacks.
   The pre-build policy check refuses a release that omits its stepping stone,
   lists a source older than it, or lists more than four sources after a later stone. Public 0.3.2 verification retains its
   historical 0.2.3 source from the verified archive. Verify
   fresh install, restart/data/token/file persistence, backups/restoration,
   compatible rollback, migration/health failures, incompatible rollback refusal,
   browser login and actual WebSocket event delivery on both architectures.
   Source backups use the new manager's CLI; posts and attachments written after
   upgrading must survive compatible rollback and target-backup restoration too.
5. Inspect infrastructure digests as well as application changes. The current
   manager refuses Postgres/Redis digest changes during an application upgrade;
   do not advertise such a release as an ordinary supported app upgrade without
   a separate reviewed maintenance path. Postgres major upgrades are explicit.
6. Check `.dockerignore`, explicit Dockerfile inputs, native Prisma generation,
   non-root UID/volume ownership, graceful shutdown, notices and image metadata.
   `python3 tests/container/context.py` exports the actual Docker context to check
   the allowlist. Build the `runtime` and `migrator` targets separately.
7. Commit/push the reviewed source and create a **new**, unused stable version tag
   `v0.MINOR.PATCH` on that exact commit. The tag triggers
   [container-release](../.github/workflows/release.yml). Do not retag 0.3.2 to
   publish documentation fixes or retry already-pushed candidate image tags.

## What automation proves

The release workflow first runs the reusable repository CI gates, then a read-only
preflight job validates the upgrade policy and refuses an already published version
before anything is built or pushed. Native AMD64 and ARM64 jobs build/load
and exercise the app/migrator, scan fixable HIGH/CRITICAL
findings, then push native images with SBOM and maximum provenance. For lifecycle
releases, separate native lifecycle jobs with a read-only token and no registry login
test every declared published source against the pushed candidate digests,
including a native browser. Their tests get no token: the release metadata of each
declared source is fetched once in an earlier step and served to the manager from
files. Only after both native and both lifecycle jobs pass does the publishing
job create the combined versioned image indexes, package the explicit bundle,
bind public files with checksums, attest the archive/checksum manifest, and publish
the GitHub release. Earlier failed jobs may leave architecture-specific candidate
images; select a new version rather than overwriting them.

Image SPDX SBOM and SLSA provenance are OCI attestations attached to the registry
images. Archive/checksum publisher attestations are GitHub artifact attestations;
these are separate surfaces. The workflow explicitly sets `sbom: true` and
`provenance: mode=max` on pushes; local loaded test images do not carry those
attestations. Build arguments appear in maximum provenance, so they must never
contain secrets. See [Docker's attestation documentation](https://docs.docker.com/build/ci/github-actions/attestations/).

Scan JSON is filtered to fixed HIGH/CRITICAL findings by this workflow. A passing
scan is not a claim of zero total vulnerabilities, nor a promise that an old
immutable image stays current as advisory databases change. Dependency CI also
runs `npm audit --audit-level=moderate`. Remediation needs a new version and the
same validation path, preserving published digests.

## Verify after publication

A successful push is not installation proof. Dispatch the public verification
workflow for the exact completed release:

```bash
gh workflow run verify-public-release.yml --ref main -f version=0.13.2
```

Substitute the newly published version. Check both native fresh-install jobs,
every source/platform lifecycle job and the final aggregate. Each lifecycle job
uses the published manager anonymously for one declared source, keeping repeated
release-metadata requests within GitHub's anonymous API budget. No local application
build or registry credentials are used. The aggregate requires both native
architectures, every declared source, browser and recovery proof, and the exact
published archive/image digests. Missing, failed, skipped or mismatched coverage
prevents a success report. Review logs and all uploaded reports for privacy before sharing.
The workflow is manually dispatched, not automatically started by publication.

Review the public manifest/digests and per-architecture SBOM/provenance, verify
all downloaded checksums, and verify the archive and checksum publisher identities:

```bash
gh attestation verify chattermost-0.12.1.tar.gz --repo ChefTaco/ChatterMost --signer-workflow ChefTaco/ChatterMost/.github/workflows/release.yml
gh attestation verify SHA256SUMS --repo ChefTaco/ChatterMost --signer-workflow ChefTaco/ChatterMost/.github/workflows/release.yml
```

The [GitHub CLI reference](https://cli.github.com/manual/gh_attestation_verify)
describes the identity checks. These commands verify the GitHub artifact
attestations; they do not assert that the Docker build attestations have a separate
GitHub/cosign image signature. Report candidate-digest testing separately from
final anonymous public-archive testing and native execution separately from
emulation. Retain operator verification receipts privately.

## 0.4.4

The 0.4.3 publication stopped before any image or bundle was published: the build-context privacy test needed the new probe helper in its explicit allowlist. The check now runs in ordinary CI as well as native release jobs. The failed tag is not an installation or upgrade source.

Fix container HTTPS and WebSocket readiness checks for verified IP product endpoints on Node 26. IP identities are checked against the certificate IP SAN without sending an invalid TLS SNI value. DNS endpoints, trusted CA validation and certificate mismatch refusal remain enforced. The release also tests upgrades from 0.4.2 alongside the existing supported baselines.

## 0.4.2

The application and migration images use a pinned, patched Node 26 runtime with maintained system libraries. Reviewed upgrade paths cover 0.3.2, 0.3.3 and 0.4.1, preserving credentials, messages and attachments.
