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

Pass installer flags after `bash -s --` (for example `--help`, `--dry-run`, `--root /srv/alloco`, or `--node-addresses 203.0.113.10`).

Everything alloco keeps on the host lives under `--root` (default `/srv/alloco`), so a read-only `/etc` is fine. The root is `0711`; `data`, `volumes`, `managed`, `backups` and `run` (the gateway's admin socket) are `0700 root:root`. The gateway's access and TLS logs go to `/srv/alloco/logs/gateway` (`0755`), readable by a log shipper such as CrowdSec or Alloy running as another user; `--log-dir /var/log/alloco` puts them in `/var/log/alloco/gateway` instead.

### First login

The control plane listens only on `127.0.0.1:4180` until you claim a panel domain. Forward it over SSH, open `http://127.0.0.1:4180`, and claim admin with the one-time setup code the installer prints:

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
- alloco loads its own config first, then the overlay on top of it. If the file cannot be read, is not valid JSON, fails those rules, or Caddy refuses it, its handlers do not run and Node › Health (`Gateway overlay`) says why. Write the file elsewhere and `mv` it into place, so a sync never reads it half-written.
- Caddy never saves the overlaid config: after a restart it comes back on alloco's own config, and the node puts the overlay back on top, so a module failing at boot cannot keep the gateway down.
- The handlers above need a gateway image built with the [CrowdSec bouncer](https://github.com/hslatman/caddy-crowdsec-bouncer) modules (`xcaddy build --with github.com/hslatman/caddy-crowdsec-bouncer/http --with github.com/hslatman/caddy-crowdsec-bouncer/appsec`, on top of `docker/gateway.Dockerfile`), installed with `--gateway-image`. Point CrowdSec's acquisition at `/srv/alloco/logs/gateway/access.log` (type `caddy`). The access log replaces the values of query parameters that carry one-time credentials (`code`, `token`, `secret`, `password`, and signed-URL signatures) in request URLs, `Referer` and `Location`.
- System backups hold `alloco.db` only: keep a copy of the overlay with `master.key`.

### Updating

Update from **Node → System** in the panel, or from the CLI with `alloco system update check` and `alloco system update start`. Both pull the latest GitHub release (`ALLOCO_UPDATE_MANIFEST_URL` overrides the feed URL; HTTPS only) and hand off to a temporary `alloco-updater` container that replaces `alloco` and rolls back on its own if readiness fails.

You can also run the updater directly from the host (never inside the running `alloco` container):

```sh
# Check update state and the next command to run
docker run --rm -v /srv/alloco/data:/data:ro ALLOCO_IMAGE alloco update status

# Apply a release manifest (rolls back automatically if readiness fails)
docker run --rm --network host --userns host \
  -v /srv/alloco/data:/data \
  -v /var/run/docker.sock:/var/run/docker.sock \
  -v /path/to/manifest.json:/manifest.json:ro \
  ALLOCO_IMAGE alloco update run --manifest /manifest.json
```

Re-running `alloco update run` without `--manifest` resumes an interrupted update.

### Restarts, backups, and recovery

- **Stopped node:** Docker restarts `alloco` on its own after a crash, OOM kill, or reboot. After a manual `docker stop` or `docker kill`, bring it back with `docker start alloco` (or re-run `install.sh`).
- **Backups:** daily snapshots of `alloco.db` land in `/srv/alloco/data/system-backups/` and never include `/srv/alloco/data/master.key`. Keep both backed up off-host.
- **Recovery:**
  ```sh
  docker run --rm -v /srv/alloco/data:/data -v /var/run/docker.sock:/var/run/docker.sock \
    ALLOCO_IMAGE alloco recover doctor

  docker run --rm -v /srv/alloco/data:/data \
    ALLOCO_IMAGE alloco recover restore-db /data/system-backups/<backup>.db
  ```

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

For hard disk quotas, mount `/srv/alloco` on XFS with `pquota` (or ext4 formatted with `-O project,quota` and mounted `prjquota`). Without it, alloco falls back to soft limits.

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
