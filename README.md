<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/alloco-wordmark-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset=".github/assets/alloco-wordmark-light.svg" />
  <img alt="Alloco" src=".github/assets/alloco-wordmark-dark.svg" height="44" />
</picture>

A simple PaaS for your web apps and game servers. Because deploying software should be sweet and tasteful.

- **Docker-native:** runs directly on Docker on a single host, with no cluster overhead.
- **Game-server ready:** YAML recipes with typed settings, install steps, config templates, graceful stop/save, and a live console.
- **Automatic HTTPS & DNS:** Caddy for web domains and Cloudflare DNS records for published game ports, managed together.
- **Secure by default:** isolated containers and networks, per-org budgets and roles, encrypted secrets, and hardened file and backup workers.
- **Batteries included:** rootless Git builds, scheduled backups, self-updates with automatic rollback, and a web panel.
- **AI-native:** HTTP API, CLI, and MCP server with scoped token permissions.

> `alloco` is pre-release: no version has shipped yet, and anything may still change.

## Install

Requires Linux with cgroup v2 and Docker Engine 29+ (API 1.54), such as Debian 13, Ubuntu, or NixOS. Run as root:

```sh
curl -fsSL https://github.com/xpdustry/alloco/releases/latest/download/install.sh | sudo bash
```

- Pass flags after `bash -s --` (`--help` lists defaults; `--reconfigure` updates an existing install while preserving custom `env` entries in `/srv/alloco/data/launch.json`).
- Host state lives under `--root` (default `/srv/alloco`), with `data`, `volumes`, `managed`, `backups`, and `run` owned `0700 root:root`.
- Gateway logs (`access.log`, `tls.log`) land in `/srv/alloco/logs/gateway` (or `--log-dir`) at `0644` so local shippers such as CrowdSec or Alloy can read them. Query values for `code`, `token`, `secret`, `password`, and signed-URL signatures are redacted; other query parameters and URL paths are logged as sent.

### First login

The control plane listens on `127.0.0.1:4180` until you claim a panel domain. Forward it over SSH, open `http://127.0.0.1:4180/bootstrap`, and sign in with the one-time code in `/srv/alloco/data/bootstrap.code` (rotated every 12 hours until used):

```sh
ssh -L 4180:127.0.0.1:4180 root@<host>
```

### Gateway overlay (CrowdSec and custom Caddy modules)

To run custom Caddy handlers in front of tenant apps, atomically write (`mv`) `/srv/alloco/data/gateway-overlay.json` (max 64 KiB). `alloco` reloads it within 30 seconds or immediately via **Node → Health → Sync gateway**:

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

- Runs on app routes only (never the panel), fails open if invalid or rejected by Caddy, and is never persisted across Caddy restarts.
- `apps` merges under alloco's own config (alloco wins conflicts; reserved `http`/`tls` keys and handler `@id`s are refused).
- CrowdSec requires a gateway image built with [`caddy-crowdsec-bouncer`](https://github.com/hslatman/caddy-crowdsec-bouncer) (`--gateway-image`) and acquisition pointed at `/srv/alloco/logs/gateway/access.log` (type `caddy`).
- Not included in system backups — back it up alongside `master.key`.

### Updating

Update from **Node → System** or via `alloco system update check` / `start` (rolls back automatically if readiness fails). To update directly from the host using the target release image:

```sh
manifest=/path/to/manifest.json image='REPLACE_WITH_ITS_IMAGES_ALLOCO'
docker pull "$image"
docker run --rm -v /srv/alloco/data:/data:ro "$image" alloco update status
docker run --rm --network host --userns host -v /srv/alloco/data:/data \
  -v /run:/host/docker-sock:ro -e ALLOCO_DOCKER_SOCKET=/host/docker-sock/docker.sock \
  -v "$manifest:/manifest.json:ro" "$image" \
  alloco update run --container alloco --manifest /manifest.json
```

Re-running `alloco update run` without `--manifest` resumes an interrupted update.

### Backups and recovery

- **Unmounted disk guard:** `alloco` refuses to start if `/srv/alloco/{data,volumes,managed,backups}` is missing rather than initializing empty state.
- **Snapshots:** daily `alloco.db` snapshots land in `/srv/alloco/backups/system/` (last 7 by default, excluding `master.key` — back up both off-host). Volume backups are `.tar.zst` archives (`tar --zstd -xf`).
- **Recovery CLI:** run from the node's current image (`docker inspect --format '{{.Config.Image}}' alloco`):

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

  recover doctor
  docker stop alloco
  recover restore-db --backup <backup-id> --revoke-credentials
  printf '%s\n' "$new_password" | recover reset-password --username <name>   # also makes <name> a Node Admin
  docker start alloco
  ```

- `restore-db` keeps the previous DB as `alloco.db.before-restore-*`. `--revoke-credentials` invalidates old sessions, tokens, and invites; accounts, passwords, and roles revert to the backup, so review them before/after restarting.
- `reset-password` enables the account and makes it a Node Admin, so run it only for an account meant to administer the node.
- Recovery commands refuse during an unfinished update — finish with `alloco update run`, or move `/srv/alloco/data/update.json` aside and clean up leftover `alloco-old` / `alloco-failed` containers before starting `alloco`.

### NixOS

Enable Docker 29+ and open ports 80/443 in `configuration.nix` before running `install.sh`:

```nix
{ pkgs, ... }: {
  virtualisation.docker.enable = true;
  virtualisation.docker.package = pkgs.docker_29; # needs Docker Engine API 1.54+

  networking.firewall.allowedTCPPorts = [ 80 443 ];
  networking.firewall.allowedUDPPorts = [ 443 ];
}
```

### Disk quotas

- Mount `/srv/alloco` on XFS with `pquota` (`projid32bit`, default in `mkfs.xfs`) or ext4 with `-O project,quota` and `prjquota`. Without it, volumes fall back to soft limits and Git builds run uncapped.
- Size `/srv/alloco` for active builds (up to 2× the build disk limit, default 20 GiB) plus ~25% of that limit in retained cache per building project.

## Recipes

Starter recipes live in [`recipes/`](recipes/). Test a recipe locally:

```sh
alloco recipe test recipes/paper.yaml --set ACCEPT_EULA=true --image ALLOCO_IMAGE --start
```

## Contributing

Requires Node 26 and pnpm (`packageManager` in `package.json`). Run the panel against a fake node locally (no Docker required; login `admin` / `alloco-fake-admin`):

```sh
pnpm install
pnpm serve:fake
pnpm --filter @alloco/panel dev
```

Run `pnpm check` before committing. See [`AGENTS.md`](AGENTS.md) for codebase conventions.
