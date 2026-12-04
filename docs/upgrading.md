# Upgrades and recovery

Choose the installed deployment type before running commands. Private
`CHAT_SERVER_DEPLOY_MODE=compose` selects the installed container manager at
`CHAT_SERVER_COMPOSE_PATH`. The native scripts do not interpret that metadata.
Keep credentials, backup paths, diagnostics and recovery evidence private.

## Supported paths

| Installed state | Target | Supported operation |
| --- | --- | --- |
| Published Compose 0.2.3 | Published Compose 0.3.2 | Run the verified **0.3.2 manager** against the existing directory with `upgrade 0.3.2` |
| Published Compose 0.3.2 | Published Compose 0.3.3 | Run the verified **0.3.3 manager** with `upgrade 0.3.3` |
| Published Compose 0.3.2, 0.3.3, 0.4.1, 0.4.2, 0.4.4, 0.4.5, 0.5.1, 0.5.2, 0.6.1, 0.6.4, 0.7.0, 0.7.1 or 0.7.2 | Published Compose 0.8.0 | Run the verified **0.8.0 manager** with `upgrade 0.8.0` |
| Published Compose 0.8.0 | Published Compose 0.9.0 | Run the verified **0.9.0 manager** with `upgrade 0.9.0` |
| Published Compose 0.9.0 | Published Compose 0.10.0 | Run the verified **0.10.0 manager** with `upgrade 0.10.0` |
| Published Compose 0.9.0 or 0.10.0 | Published Compose 0.11.0 | Check `TRUSTED_PROXIES`, then run the verified **0.11.0 manager** with `upgrade 0.11.0` |
| Published Compose 0.9.0, 0.10.0 or 0.11.0 | Published Compose 0.12.0 | Check free disk (and `TRUSTED_PROXIES` from 0.9.0 or 0.10.0), then run the verified **0.12.0 manager** with `upgrade 0.12.0` |
| Published Compose 0.9.0, 0.10.0, 0.11.0 or 0.12.0 | Published Compose 0.12.2 | From 0.11.0 or earlier check free disk (and `TRUSTED_PROXIES` from 0.9.0 or 0.10.0), then run the verified **0.12.2 manager** with `upgrade 0.12.2` |
| Published Compose 0.9.0, 0.11.0, 0.12.0 or 0.12.2 | Published Compose 0.12.3 | From 0.11.0 or earlier check free disk (and `TRUSTED_PROXIES` from 0.9.0), then run the verified **0.12.3 manager** with `upgrade 0.12.3` |
| Compose 0.10.0 | Published Compose 0.12.3 | Upgrade to **0.12.2** first, then to 0.12.3 |
| Published Compose 0.9.0, 0.12.0, 0.12.2 or 0.12.3 | Published Compose 0.13.0 | Read the [0.13.0 upgrade notes](releases.md#upgrade-notes-for-0130) (from 0.9.0 also check free disk and `TRUSTED_PROXIES`), then run the verified **0.13.0 manager** with `upgrade 0.13.0` |
| Compose 0.10.0 | Published Compose 0.13.0 | Upgrade to **0.12.2** first, then to 0.13.0 |
| Compose 0.11.0 | Published Compose 0.13.0 | Upgrade to **0.12.3** first, then to 0.13.0 |
| Compose 0.3.2 to 0.7.2 | A release after 0.8.0 | Upgrade to the **0.8.0 stepping stone** first, then to the target |
| Compose 0.8.0 | A release after 0.9.0 | Upgrade to the **0.9.0 stepping stone** first, then to the target |
| Published Compose 0.9.0, 0.12.2, 0.12.3 or 0.13.0 | Published Compose 0.13.1 | Run the verified **0.13.1 manager** with `upgrade 0.13.1` |
| Compose 0.13.1 | Same version | No upgrade required; `start` checks/starts the selected release |
| Compose 0.9.0, 0.10.0, 0.11.0, 0.12.0, 0.12.2, 0.12.3 or 0.13.0 | A future release | Only when that published target explicitly lists the installed version in `release.json` → `upgrade_from` and the path has release-test coverage |
| Compose with a recorded previous release | That previous release | `rollback`, only when generation, lineage and actual schema checks permit it |
| Native SSH/systemd | Compatible newer native release | Verified backup, then the native staged migration/preflight/activation transaction |
| Native SSH/systemd or JSON store | Compose | Separate authorized migration; not an ordinary version upgrade or a cross-installation `restore` |

Release **0.13.1** accepts direct upgrades from **0.9.0**, **0.12.2**, **0.12.3** and **0.13.0**. An installation on 0.12.0 can go through 0.12.2. An installation on 0.11.0 must first upgrade to 0.12.3,
an installation on 0.10.0 must first upgrade to 0.12.2,
an installation on 0.8.0 must first upgrade to the 0.9.0 stepping
stone, an installation on 0.3.2 to 0.7.2 to the 0.8.0 stepping stone and then 0.9.0,
and an older 0.2.3 installation must first upgrade to the historical 0.3.2 release
using its verified manager; a direct 0.11.0 → 0.13.0, 0.10.0 → 0.13.0, 0.8.0 → 0.13.0, 0.7.2 → 0.13.0 or 0.2.3 → 0.13.0
path is unsupported.
The `v0.4.0`, `v0.5.0`, `v0.6.0`, `v0.6.2` and `v0.6.3` tags were never published as releases and are not upgrade targets.
Do not infer a path from version ordering, source tags or the presence
of an architecture-specific image. Failed candidate versions are not installations.
Future releases must add and test their paths before publication; see
[maintainer releases](releases.md). There is no mutable `latest` update channel.
Releases 0.3.2, 0.8.0 and 0.9.0 are **stepping stones**: each accepts every
earlier supported source since the previous stone. A later release only needs to
be reachable from the newest stone before it, so releases after 0.9.0 list 0.9.0
and at most three newer releases, and an older installation upgrades to 0.9.0
first. 0.9.0 is a stone because it is the first release that verifies scrypt
password hashes, which later releases write by default: a `rollback` from them
always lands on a release that can still verify every password. The release test
runner enforces this and exercises every declared source on each native
architecture. This coverage requirement does not publish a future version or
change an immutable published manifest.

## Upgrading to 0.12.0 moves history into per-entity rows

0.12.0 stores posts, edit history, reactions, file records,
audit and supervision events as one `RuntimeEntity` row each instead of inside the
single `RuntimeState` document, so a write no longer copies and sends the whole
history ([storage scaling](development.md#storage-scaling)). Its migration only adds
that table and an index; `schema_generation` stays 1, so the manager's `rollback`
to 0.9.0, 0.10.0 or 0.11.0 stays permitted. 0.12.0 upgrades from 0.11.0, 0.10.0 and the
0.9.0 stepping stone; an upgrade from 0.10.0 or 0.9.0 also takes the 0.11.0 changes below
(check `TRUSTED_PROXIES` first). 0.12.2 and 0.12.3 make the same move when upgraded to from 0.11.0 or
earlier, and 0.13.0 when upgraded to from 0.9.0; from 0.12.0 or later the history is already in rows. See the [0.12.0 upgrade notes](releases.md#upgrade-notes-for-0120).

**What happens at the upgrade.** The manager applies the migration as usual. At
its first start the new application copies the history out of the `default`
document into rows, in one transaction, before it reports ready; the `default`
document itself is not changed. Startup takes longer on a large installation
(about 10 seconds for 100,000 posts on a CI runner). If that start is
interrupted, nothing is kept and the next start migrates again.

Before upgrading, in addition to the [container procedure](#container-upgrade-procedure):

1. Take the backup with the target's manager and keep it off-host, as always.
2. Check free disk: the database grows by about the size of its current state
   (rows plus the unchanged `default` document), so keep at least twice the size
   of the backup's `database.dump`, plus the usual backup space, free.

After upgrading, verify as usual (`status`, sign-in, retained messages and files,
a new post and its WebSocket `posted` event). The new release rewrites `default`
as a mirror of the whole state at every clean shutdown and every
`LEGACY_STATE_MIRROR_SECONDS` when configured with a positive interval and writes
have occurred. The default is 0 (clean shutdown only). PostgreSQL assembles the
mirror from the runtime rows. Rollback to a version that only reads `default`
requires a successful mirror, which is subject to PostgreSQL's JSONB value size
limit. Never edit `default` by hand while the application runs.

**Rollback.** `rollback` drains the application first, which writes the mirror, so
the earlier release starts on a `default` document that includes everything
written since the upgrade. If the application had not stopped cleanly (it crashed
or was killed), the drain finds a non-zero exit, the rollback stops and the manager
restarts the new release instead, reporting `Release activation failed; the prior
application image was restored after schema checks. The database was not
restored.` The new release then serves the authoritative rows and rewrites the
mirror at its next clean stop, so run `rollback` again once `status` shows it
ready; nothing needs forcing. Whatever the earlier release writes is picked up by
the next upgrade: the new release sees that `default` changed after its last
mirror and migrates from it again.

After a rollback, `start` (for example after a host reboot or a `backup` that left
the application stopped) works on the earlier release too: the earlier release's
migrator does not know the newer migration and would refuse the database, so the
manager installed by the upgrade, which stays in place after a rollback, validates
the recorded schema with the newest verified validator instead and starts the
selected release if it is compatible.

**Restore.** A backup taken by the new release holds the rows, the `core` and
`layout` rows and the mirrored `default` document, consistent because backups
drain the application; restoring it selects the new release. Restoring a backup
taken before the upgrade selects the earlier release and its own document, as
before.

The `default` mirror stays (and with it the extra storage) while the supported
rollback targets still read it; a later release that no longer lists 0.11.0 or
earlier as a rollback target can stop writing it.

## Upgrading to 0.11.0 refuses an empty `TRUSTED_PROXIES` prefix

**Check `TRUSTED_PROXIES` before upgrading** (in a Compose installation, in
`secrets/runtime.env`; natively, in the protected `.env`), especially if it was
edited by hand. An entry with an empty prefix, such as `192.0.2.0/`, used to be
read as `/0` and trusted every address, so any client could set its own
rate-limit source address with `X-Forwarded-For`. 0.11.0 stops startup with an
`Invalid TRUSTED_PROXIES entry` error instead. A Compose upgrade with such an
entry fails its readiness check and the manager restarts the previous release;
correct the entry (for example `192.0.2.0/24`, keeping the file's mode 600) and
run the upgrade again. Entries may now also be separated by spaces and may use
the presets `loopback`, `private` and `linklocal`.

Rate limiting now runs on HiveCommon. Budgets, settings, routes and the 429 body
are unchanged and Redis counters keep their one-minute window. Without Redis,
each budget is a token bucket that refills continuously, so `Retry-After` is the
wait for the next request, and `RATE_LIMIT_MAX_KEYS` bounds each budget's keys
separately. 0.11.0 adds no database migration and the stored layout is
unchanged, so `rollback` to 0.10.0 or 0.9.0 is compatible. An installation
upgrading from 0.9.0 also takes the 0.10.0 changes below (scrypt for new password
hashes). See the [0.11.0 upgrade notes](releases.md#upgrade-notes-for-0110).

## Upgrading to 0.10.0 switches new password hashes to scrypt

0.10.0 hashes new and changed passwords with scrypt and replaces each bcrypt hash
at that account's next successful sign-in; existing passwords keep working and no
reset is needed. Releases before 0.9.0 cannot verify scrypt, so **roll back only to
0.9.x** (the manager's `rollback` from 0.10.0 lands on 0.9.0). `PASSWORD_HASHING=bcrypt`
in the protected runtime configuration keeps the old behaviour; set it before
upgrading if a native installation may still need to go back below 0.9.0. Deleting
a thread's root now removes the whole thread, including other people's replies;
threads deleted before the upgrade are not changed. No database migration is added
and the stored layout is unchanged. See the
[0.10.0 upgrade notes](releases.md#upgrade-notes-for-0100).

## Upgrading to 0.9.0 removes deleted attachments and old unattached uploads

About a minute after 0.9.0 starts, its first sweep **permanently removes** the
attachment files of posts deleted earlier and uploads older than a week that no
post references. Set `ORPHAN_UPLOAD_GRACE_HOURS=0` in the protected runtime
configuration before upgrading to keep both; attachments of posts deleted after
the upgrade are removed at the next sweep whatever the setting. Take the backup
below first if you may need any of them. Also review the other
[0.9.0 upgrade notes](releases.md#upgrade-notes-for-090): post `order` is newest
first, the container health check now calls `/health/ready`, and the import
helper no longer accepts `--token`.

## Upgrading to 0.8.0 deletes posts in channels with a retention limit

0.8.0 enforces channel **Retention days**. Values saved through the channel
Policy form by earlier releases were never applied; 0.8.0 moves them onto the
channel at startup and its first purge, about a minute later, **permanently
deletes** older posts, their attachments and older uploads in those channels.
Rollback does not restore them. Before upgrading, list and clear any limits you
do not want enforced, using the query and steps in the
[0.8.0 upgrade notes](releases.md#upgrade-notes-for-080), then take the backup below.

## Container upgrade procedure

Use the existing installation directory, account and Compose project. The paths
below are examples; substitute your protected installation location. Confirm free
disk for the database dump, complete file tree and any restoration safety copy.
Keep the readiness administrator password current in `secrets/runtime.env` and
retain all other credentials. Coordinate a seeded bot's runtime token as described
in [Hermes configuration](hermes-compatibility.md#chattermost-bot-setup).
If protected runtime configuration needs changing, coordinate the app recreation
first and confirm current readiness before starting the upgrade procedure;
editing the mounted file alone does not reload the running process.

1. Download and verify the target bundle using [container installation](containers.md#install-a-release).
   Use a fresh download directory. Preserve the release's `release.json`, checksums
   and verification result privately. The bundle supplies the new manager for an
   installation whose older manager does not yet implement lifecycle commands.
2. Review the target's `upgrade_from`, infrastructure image digests and schema
   contract. Verify the current `status`, and take a backup with the new manager.
   Plan a brief interruption: backup drains the app and resumes it afterward if
   it was running. In this example, both commands use the downloaded 0.13.1 tool:

   ```bash
   ./chattermost-0.13.1/chattermost --directory /srv/chattermost status
   ./chattermost-0.13.1/chattermost --directory /srv/chattermost backup
   ```

   Save the printed backup path privately, copy the complete backup off-host and
   check its integrity manifest. A restore rehearsal belongs in a separate,
   deliberately provisioned recovery environment; the normal `restore` command
   refuses a different installation identity. Do not improvise a second writer
   or run `setup` over the existing directory.
3. Request the exact version:

   ```bash
   ./chattermost-0.13.1/chattermost --directory /srv/chattermost upgrade 0.13.1
   /srv/chattermost/chattermost --directory /srv/chattermost status
   ```

   The example assumes the download directory contains `chattermost-0.13.1/`;
   do not run it from inside that extracted directory with the same relative path.
   After a successful upgrade, the manager is installed at the installation root.
4. Check public HTTPS ping/client configuration against the selected manifest's
   version and full revision, then verify browser login, existing bot-token
   authentication, retained messages/files and authenticated WebSocket delivery.
   A container health check or unauthenticated WSS connection alone is insufficient.
   Keep any screenshots or message identifiers in private evidence.

The manager verifies release asset SHA-256 digests and cached file integrity,
checks the explicit source-version policy, and pulls the target application and
migration images before stopping the writer. It then drains the single app,
checks actual schema/history, creates a consistent database/files backup, validates
the migration image's declared schema, runs migrations under a database lock,
activates the selected image and tests authenticated HTTP/WebSocket readiness.
It records the previous application version and recovery state privately. Secrets
and persistent volumes retain their installation identity.

Use the manager for this sequence. Editing image variables, pulling images and
running `docker compose up -d` alone bypasses release/path/recovery checks. An
upgrade refuses changed Postgres/Redis image digests or a Postgres major change;
those require separate reviewed infrastructure maintenance. Changing the origin,
rotating credentials and moving installations are separate operations too.

## Failure recovery and rollback

If activation fails, automatic recovery can restart the previous image only when
known migration history, schema generation/ancestry and an actual schema comparison
prove it compatible. It never restores an older database automatically. A failed,
unknown or incompatible schema leaves the app stopped with protected evidence.

Inspect `status`, `diagnostics.log`, `pending.json`, `migration-evidence.json`,
`transactions.jsonl` and `evidence/` privately. Do not delete a pending record to
unblock `start`. For an interrupted image transition:

```bash
/srv/chattermost/chattermost --directory /srv/chattermost recover
```

`recover` repeats compatibility/readiness checks; it cannot complete an interrupted
database restoration or repair an unknown schema. For an intentional application
rollback to the recorded previous version:

```bash
/srv/chattermost/chattermost --directory /srv/chattermost rollback
```

This retains the forward database; it may be refused even when the older image is
available. After a fresh installation or native migration, no previous container
release may be recorded. Keep the newer manager when the app rolls back to the
recorded previous release.

Database/files restoration is an explicit point-in-time recovery operation:

```bash
/srv/chattermost/chattermost --directory /srv/chattermost restore /srv/chattermost/backups/SELECTED_BACKUP --confirm-database-replacement
```

Use a real verified backup path. Restoration checks hashes, archive paths, project
identity, database credentials, public origin and Postgres major, then takes a
safety copy and replaces database/files together while writes are stopped. It
restores the matching secret files and selected release. Writes after the selected
backup are discarded; preserve newer evidence and choose the recovery point
explicitly. Failure leaves the app stopped. Backups are unencrypted and include
credentials; supply protected off-host retention/encryption separately.

## Native upgrades and migration rollback

For an installation still in native mode, use the [native deployment transaction](deployment.md#commands)
after a consistent, verified recovery checkpoint. Expansion-only migration policy,
manifest/digest verification, the deployment lock, isolated read-only preflight,
activation and health checks remain required. The native `backup.sh` helper alone
does not coordinate writer/file consistency or supply a complete verified recovery
package. Follow the [backup boundary](deployment.md#backups-and-rollback).

Use [native code rollback](../deploy/ROLLBACK.md) only for a verified recorded
predecessor with the required schema/configuration contract. Do not switch symlinks
manually. A native-to-Compose migration is governed by the separate
[migration procedure](container-migration.md). Its retired native database becomes
stale after cutover: returning to it requires a verified current forward checkpoint
and an installation-specific recovery procedure. Container `rollback` does not
cross this boundary, and neither native deploy/rotation scripts nor the retired
native service should be run against the active Compose installation.
