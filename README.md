# alloco

A simple PaaS for your web apps and game servers. Because deploying software should be sweet and tasteful.

- **Docker-native:** runs directly on Docker on a single host, with no cluster overhead.
- **Game-server ready:** YAML recipes with typed settings, install steps, config templates, graceful stop/save, and a live console.
- **Automatic HTTPS & DNS:** Caddy for web domains and Cloudflare DNS records for published game ports, managed together.
- **Secure by default:** isolated containers and networks, per-org budgets and roles, encrypted secrets, and safe file and backup handling.
- **Batteries included:** rootless Git builds, scheduled backups, self-updates with automatic rollback, and a web panel.
- **AI-native:** HTTP API, CLI, and MCP server with explicit approval gates for destructive actions.

> `alloco` is pre-release: no version has shipped yet, and anything may still change.

## Install

Requires Linux with cgroup v2 and Docker Engine 29+ (API 1.54), such as Debian 13, Ubuntu, or NixOS. Run as root on the host:

```sh
curl -fsSL https://github.com/xpdustry/alloco/releases/latest/download/install.sh | sudo bash
```

Pass installer flags after `bash -s --` (for example `--help`, `--dry-run`, `--root /srv/alloco`, or `--node-addresses 203.0.113.10`). A release's `install.sh` installs that release (`releases/download/<tag>/install.sh` for a given one); the one in this repository needs `--image`. `--gateway-cpu-millis` and `--gateway-memory-mib` cap the gateway container (`--help` prints the defaults), and `--address-pool` picks the private `/16` new projects' networks come from. Re-running it with `--reconfigure` sets the installer's settings again from its flags, so one you leave out goes back to its default, except the address pool and the gateway's limits, which stay as they are unless you pass them. Any other variable you added to the `env` of `/srv/alloco/data/launch.json` (such as `ALLOCO_LOG_LEVEL`) is kept.

When it finishes, `install.sh` prints the update and recovery commands below with your paths, container name and image filled in. The ones here assume the defaults (`--root /srv/alloco`, Docker's socket at `/run/docker.sock`).

Everything alloco keeps on the host lives under `--root` (default `/srv/alloco`), so a read-only `/etc` is fine. `data`, `volumes`, `managed`, `backups` and `run` (the gateway's admin socket) are `0700 root:root`.

The gateway's `access.log` and `tls.log` go to `/srv/alloco/logs/gateway`, or to `DIR/gateway` with `--log-dir DIR` (outside the root, such as `/var/log/alloco`). The directories are `0755` and the files `0644`: **any local user of the host can read them**, whether or not you run a log shipper such as CrowdSec or Alloy. In every request URL, `Referer` and `Location` the access log replaces the values of the query parameters `code`, `token`, `secret` and `password` (any case) and of signed-URL signatures (`X-Amz-Signature`, `sig`, ...); other parameter names (`api_key`, `access_token`, ...) and secrets in URL paths are logged as sent. `install.sh` creates the root `0711`, traversable but not listable, so a log shipper running as another user reaches the logs; a root that already exists keeps its mode, and a `0700` root keeps it out.

### First login

The control plane listens only on `127.0.0.1:4180` until you claim a panel domain. Forward it over SSH, open `http://127.0.0.1:4180/bootstrap`, and claim admin with the one-time setup code in `/srv/alloco/data/bootstrap.code` (a fresh one every 12 hours until it is used):

```sh
ssh -L 4180:127.0.0.1:4180 root@<host>
```

### Gateway overlay (CrowdSec AppSec and other Caddy modules)

To run your own Caddy handlers in front of every app, write `/srv/alloco/data/gateway-overlay.json` (that is, `ROOT/data/gateway-overlay.json`; at most 64 KiB, a regular file, not a symlink). alloco reads it again on every gateway sync, within 30 seconds or at once with **Sync gateway** in Node › Health: no reinstall, no restart.

```json
{
  "apps": {
    "crowdsec": {
      "api_url": "http://127.0.0.1:8080",
      "api_key": "BOUNCER_KEY",
      "appsec_url": "http://127.0.0.1:7422"
    }
  },
  "handlers": [{ "handler": "crowdsec" }, { "handler": "appsec" }]
}
```

- `apps` is merged under alloco's own Caddy apps; alloco's values win any conflict. `apps.http.servers`, `apps.http.http_port`, `apps.http.https_port`, `apps.tls.automation` and `apps.tls.certificates` are refused, and so is any key of `apps.http` or `apps.tls` not spelled in plain lowercase (`a-z`, `0-9`, `_`).
- `handlers` run before the proxy on every app's domain, never on the panel's, so a broken bouncer cannot lock you out of the panel.
- On every change of routes, every node start and every change of Cloudflare's ranges, the node loads its own config first and the overlay a moment later: requests in between run without the overlay's handlers. The overlay fails open, by design.
- If the file cannot be read, is not valid JSON or fails those rules, its handlers do not run and Node › Health (`Gateway overlay`) says why; alloco reads the file again on every sync, within 30 seconds. If Caddy refuses the overlay (a module whose API is not up yet, say), alloco keeps serving its own config and tries the same overlay again every 5 minutes; an edited file is tried within 30 seconds, and **Sync gateway** tries at once. Write the file elsewhere and `mv` it into place, so a sync never reads it half-written.
- Caddy never saves the overlaid config: after a restart it comes back on alloco's own config, and the node puts the overlay back on top, so a module failing at boot cannot keep the gateway down.
- `handlers` may not hold an `@id`: every domain's route gets a copy, and Caddy refuses a repeated one.
- The handlers above need a gateway image built with the [CrowdSec bouncer](https://github.com/hslatman/caddy-crowdsec-bouncer) modules (`xcaddy build --with github.com/hslatman/caddy-crowdsec-bouncer/http --with github.com/hslatman/caddy-crowdsec-bouncer/appsec`, on top of `docker/gateway.Dockerfile`), installed with `--gateway-image`. Point CrowdSec's acquisition at `/srv/alloco/logs/gateway/access.log` (type `caddy`).
- System backups hold `alloco.db` only: keep a copy of the overlay with `master.key`.

### Updating

Update from **Node → System** in the panel, or from the CLI with `alloco system update check` and `alloco system update start`. Both pull the latest GitHub release (`ALLOCO_UPDATE_MANIFEST_URL` overrides the feed URL; HTTPS only) and hand off to a temporary `alloco-updater` container that replaces `alloco` and rolls back on its own if readiness fails.

You can also run the updater directly from the host, from the new release's image (never inside the running `alloco` container). Pull that image first: the updater refuses one the host does not have. It pulls the release's gateway and builder images itself, and sets them in `launch.json` for the new version; a rollback puts the previous ones back.

```sh
manifest=/path/to/manifest.json image='REPLACE_WITH_ITS_IMAGES_ALLOCO'
docker pull "$image"

# Check update state and the next command to run
docker run --rm -v /srv/alloco/data:/data:ro "$image" alloco update status

# Apply the release (rolls back automatically if readiness fails)
docker run --rm --network host --userns host -v /srv/alloco/data:/data \
  -v /run:/host/docker-sock:ro -e ALLOCO_DOCKER_SOCKET=/host/docker-sock/docker.sock \
  -v "$manifest:/manifest.json:ro" "$image" \
  alloco update run --container alloco --manifest /manifest.json
```

Re-running `alloco update run` without `--manifest` resumes an interrupted update.

### Restarts, backups, and recovery

- **Stopped node:** Docker restarts `alloco` on its own after a crash, OOM kill, or reboot. After a manual `docker stop` or `docker kill`, bring it back with `docker start alloco` (or re-run `install.sh`).
- **Missing data disk:** `alloco` will not start when `/srv/alloco/data`, `volumes`, `managed` or `backups` is missing (say, a disk that did not mount at boot) rather than start over empty. Mount it, then `docker start alloco`.
- **Backups:** daily snapshots of `alloco.db` land in `/srv/alloco/backups/system/` (the last 7 by default, `ALLOCO_SYSTEM_BACKUPS_KEEP` in `launch.json`) and never include `/srv/alloco/data/master.key`. Keep both backed up off-host.
- **Volume backup archives:** zstd-compressed tars (`.tar.zst`); open one with `tar --zstd -xf <archive>`. Backups taken before compression stay plain `.tar`. On S3, verification checks each archive's size and ETag when it is uploaded instead of reading it back; local backups are read back in full.
- **Recovery:** run these from the image the node runs (`docker inspect --format '{{.Config.Image}}' alloco`). `doctor` reads everything and changes nothing; given the Docker socket (mounted, and named by `ALLOCO_DOCKER_SOCKET` or `--socket`, as below) it checks the node's container too.

  ```sh
  image='REPLACE_WITH_THE_NODE_IMAGE'
  recover() {
    docker run --rm -i --network host --userns host \
      -v /srv/alloco/data:/srv/alloco/data -e ALLOCO_DATA_DIR=/srv/alloco/data \
      -v /srv/alloco/backups:/srv/alloco/backups -e ALLOCO_BACKUPS_DIR=/srv/alloco/backups \
      -v /srv/alloco/volumes:/srv/alloco/volumes:ro -e ALLOCO_VOLUMES_DIR=/srv/alloco/volumes \
      -v /run:/host/docker-sock:ro -e ALLOCO_DOCKER_SOCKET=/host/docker-sock/docker.sock \
      "$image" alloco recover "$@"
  }

  recover doctor                  # lists the system backups by ID

  docker stop alloco
  recover restore-db --backup <backup-id> --revoke-credentials
  printf '%s\n' "$new_password" | recover reset-password --username <name>   # if need be
  docker start alloco
  ```

  `restore-db` keeps the database it replaces beside it as `alloco.db.before-restore-<time>`. A restored database lets back in every session, API token and invite it knew when the backup was taken, including those revoked since: `--revoke-credentials` revokes them all, so everyone signs in again. It does not touch accounts, which come back as the backup had them: their passwords of then, accounts disabled or removed since enabled again, and the roles, organization memberships and node admins of then. Before `docker start`, reset the password of every account whose password changed since; once the node runs, review **Node → People** and each organization's members.

  `restore-db` and `reset-password` refuse while an update is unfinished, as its rollback would put the pre-update database back. Finish it with `alloco update run`; if it cannot finish, move `/srv/alloco/data/update.json` aside to give the update up and run the recovery again. Then leave one node container, the one of the release you ran the recovery from, and remove the update's others (`docker ps -a --filter name=alloco` lists them: `alloco`, the previous node parked as `alloco-old`, a failed candidate kept as `alloco-failed`), as a leftover `alloco-old` fails the next update. To keep the previous node: `docker rm alloco alloco-failed`, `docker rename alloco-old alloco`, `docker start alloco`. To keep the new one: `docker rm alloco-old alloco-failed`, `docker start alloco`.

### NixOS

Add Docker 29+ and ports 80/443 to `configuration.nix` before running `install.sh`:

```nix
{ pkgs, ... }: {
  virtualisation.docker.enable = true;
  virtualisation.docker.package = pkgs.docker_29; # needs Docker Engine API 1.54+

  # Caddy runs on the host network
  networking.firewall.allowedTCPPorts = [ 80 443 ];
  networking.firewall.allowedUDPPorts = [ 443 ];
}
```

### Disk quotas and build disks

For hard disk quotas, mount `/srv/alloco` on XFS with `pquota` (or ext4 formatted with `-O project,quota` and mounted `prjquota`). Without it, alloco falls back to soft limits for volumes, and Git builds run with no disk cap at all. Git builds take quota project ids from 2^30, so an XFS filesystem needs `projid32bit` (the `mkfs.xfs` default); without it, alloco logs `Git builds run without a disk cap` and builds run uncapped.

Git builds live on the same filesystem as volumes. While a build runs, its checkout and image on one side and its project's build cache on the other can each use the build disk setting (20 GiB by default), so one build can use twice that. Between builds, each project keeps about a quarter of the setting as cache, up to half after a build that was cancelled or timed out. Size `/srv/alloco` for one running build plus a quarter of the setting for every project that builds. Without hard quotas nothing counts a cache, so a build that fails or is stopped empties its project's and the next one starts cold.

## Recipes

Starter game-server recipes (Mindustry, Paper) live in [`recipes/`](recipes/). Test any recipe locally before deploying:

```sh
alloco recipe test recipes/paper.yaml --set ACCEPT_EULA=true --image ALLOCO_IMAGE --start
```

## Contributing

Requires Node 26 and pnpm (`packageManager` in `package.json`). Run the panel and fake node locally (no Docker required; login is `admin` / `alloco-fake-admin`):

```sh
pnpm install
pnpm serve:fake
pnpm --filter @alloco/panel dev
```

Run `pnpm check` before committing. See [`AGENTS.md`](AGENTS.md) for codebase conventions.
