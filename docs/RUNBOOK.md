# Runbook

The upgrade, going back and the restore were carried out as written on 2026-12-24, with a copy of real data from migration 017 to 021.

For the Docker deployment in `docker-compose.yml`. Run the commands in the folder of this repository on the server.

Two things are **not** in a backup, so keep them elsewhere yourself: `.env` (with `SECRET_KEY`) and the certificate files in `/data/tls`.

## Before you change anything

`.env` has to describe the server as it runs now, or an upgrade changes how it is reached. Compare these before upgrading:

```bash
docker compose exec app printenv | grep -E '^(PUBLISHED_HOST|TLS_|BACKUP_|COOKIE_SECURE|BROWSER_KEY)' | sort   # what runs now
docker compose config | grep -E ' (PUBLISHED_HOST|TLS_|BACKUP_|COOKIE_SECURE|BROWSER_KEY)' | sort        # what an upgrade would use
```

`PUBLISHED_HOST` comes from `APP_BIND` in `.env`. Without it, the server can only be reached from its own machine. Leave `COOKIE_SECURE` empty when this server does HTTPS itself: `false` would let the sign-in cookie travel over plain HTTP.

## Upgrade

1. Make a backup and copy it out of the container, with the certificates:

   ```bash
   B=before-upgrade-$(date +%F-%H%M)
   docker compose exec app npm run backup -- /data/backups/$B
   mkdir -p ~/vr-backups && chmod 700 ~/vr-backups
   docker compose cp app:/data/backups/$B ~/vr-backups/$B
   docker compose cp app:/data/tls ~/vr-backups/$B-tls      # only if you use HTTPS here
   ```
2. Keep the image that runs now, to be able to go back:

   ```bash
   docker tag $(docker inspect -f '{{.Image}}' $(docker compose ps -q app)) visual-regression-app:rollback
   ```
3. Build the new version. The old one keeps running: `git pull && docker compose build`
4. Wait until no run is active (Runs page), then switch: `docker compose up -d`. Migrations run at the start, and the worker waits for them. From 1.0, this adds the `worker` container. Scenarios that were running go back to the queue.
5. Check: `docker compose ps` says `healthy` for `app` and `worker`, you can sign in, and a run of one scenario finishes. `docker compose logs app worker` shows why if not.

## Go back to the previous version

Migrations 018 to 021 only add to the database, so the 1.0 database also works with the version before it. Nothing has to be restored:

```bash
docker tag visual-regression-app:rollback visual-regression-app:latest
docker compose up -d --no-build app
```

What the older version does not know, it ignores: checkpoints that are set aside count again, retried runs show both results, and **Start with…** does not run, so a banner it used to close shows up as a change. Do not approve those. For a later version, read its entry in [CHANGELOG.md](../CHANGELOG.md) first. If the new version damaged data, restore the backup instead.

**From the version with migrations 022 and 023** back to 1.0, the database needs nothing either, but 1.0 has no worker container and needs its own Compose file:

```bash
docker compose rm -sf worker                             # with the newer Compose file still in place
git checkout <the version you ran before>
docker tag visual-regression-app:rollback visual-regression-app:latest
docker compose up -d --no-build app
```

Before going back, wait until no run is active. 1.0 shows scenarios that ran out of time as not finished, does not know limits per project of a token (**revoke those tokens first: 1.0 lets them see everything**), and does not apply the conditions, network list and test data of the project settings.

## The worker refuses to start

`docker compose ps` shows `worker` restarting, and the Monitor page says "refusing to run scripts". The host does not let containers make the sandbox that keeps scripts away from the server's secrets. The step debugger refuses for the same reason. In order of preference:

1. Allow it on the host. On Ubuntu 23.10 and later: `sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0`. On older Debian: `sudo sysctl -w kernel.unprivileged_userns_clone=1`. Put the line in `/etc/sysctl.d/99-userns.conf` to keep it after a restart. This applies to every program on that machine.
2. Accept that whoever writes scenario scripts can read the server's secrets, as in 1.0: `SCRIPT_SANDBOX=auto` in `.env`, then `docker compose up -d`.

## Run everything in one container

For a machine with little memory. The sandbox stays, but a scenario that uses up the memory now does so next to the server:

```bash
docker compose -f docker-compose.yml -f docker-compose.single.yml up -d --build
```

Use both files with every later command, or set `COMPOSE_FILE=docker-compose.yml:docker-compose.single.yml` in `.env`. `WARM_BROWSER_MINUTES=0` saves another 450 MB between runs.

## A scenario fails, or a worker is gone

1. **Diagnostics** next to the scenario on the run page has the cause, the pictures and what changed since the last time it worked.
2. `failed` with "worker heartbeat lost" or "killed by the system" means the machine ran out of memory more often than not. Compare the memory on the Diagnostics page with what the machine has, and lower `WORKER_CONCURRENCY`.
3. **Monitor** shows workers that stopped answering. What they were doing moves to another worker after a minute.

## A reference image is damaged

Runs of that page fail with "the reference image … cannot be used", and the daily check reports it (Access page, webhook).

1. `docker compose exec app npm run verify` lists every one.
2. Take the file from a backup: `objects/<characters 1–2>/<characters 3–4>/<fingerprint>`, to the same place under `/data/objects`, owned by `node`.
3. Without a backup, roll the reference back to an earlier revision, or run the page and approve it again.

## Restore a backup

A restore needs an empty database. Work with new volumes, and delete the old ones only once the restore is checked. This example restores next to the running server, on port 8799, which is also the way to rehearse it:

```bash
cp .env restore.env && chmod 600 restore.env             # then set APP_PORT=8799 and APP_BIND=127.0.0.1 in restore.env
C="docker compose -p vr-restore --env-file restore.env"
B=~/vr-backups/before-upgrade-2026-12-24-1500            # the backup to restore

$C up -d --wait postgres
$C run --rm --no-deps --user root --entrypoint sh -v "$B:/restore:ro" app -c 'mkdir -p /data/backups && cp -r /restore /data/backups/restore && chown -R node:node /data'
$C run --rm --no-deps --user root --entrypoint sh -v "$B-tls:/tls:ro" app -c 'cp -r /tls /data/tls && chown -R node:node /data/tls'   # only for HTTPS
$C run --rm --no-deps app npm run restore -- /data/backups/restore
$C up -d
```

The restore prints the number of rows per table and stops, without changing anything, if a file is damaged. Then sign in, open a reference, and run a scenario.

- `SECRET_KEY` must be the one the backup was made with.
- Everybody who used single sign-on signs in again. API tokens keep working.
- To throw the rehearsal away: `$C down -v`. Check that it says `-p vr-restore`: the same command without it deletes the real data.
- To put it into service, stop the old server (`docker compose stop app worker`), and start the restored one with the real `APP_PORT` and `APP_BIND` in `restore.env`. From then on use `-p vr-restore --env-file restore.env` with every command.

## The disk is full

Runs stop with infrastructure errors, and automatic backups fail (Access page). References are not damaged: images are written completely or not at all.

1. See what uses the space: `docker compose exec app du -sh /data/objects /data/backups /data/thumbs` and `docker system df`.
2. Free some at once: old images with `docker image prune`, and thumbnails, which are made again when needed: `docker compose exec app sh -c 'rm -rf /data/thumbs/*'`. Copy older backups elsewhere before deleting them.
3. Then set how long projects keep finished runs (Settings, Clean-up), look at the preview on the Access page, and run the clean-up. `RETENTION_INTERVAL_HOURS=24` in `.env` repeats it every day.
4. Never delete files in `/data/objects` by hand. References point to them.

`visual_disk_free_bytes` in `/api/metrics` warns before it happens (README, Monitoring).

## SECRET_KEY is lost

Only sign-in passwords and secret variables are encrypted with it. Projects, runs, references and API tokens are not affected.

1. Put a new key in `.env`: `openssl rand -hex 32`, then `docker compose up -d`.
2. In each project, under **Sign-in & secrets**, enter every password and secret variable again. Until then, scenarios that need them fail and say so.

Do the same, on purpose, if the key has leaked, and change the passwords themselves too.
