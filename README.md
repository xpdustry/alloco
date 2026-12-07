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

### First login

The control plane listens only on `127.0.0.1:4180` until you claim a panel domain. Forward it over SSH, open `http://127.0.0.1:4180`, and claim admin with the one-time setup code the installer prints:

```sh
ssh -L 4180:127.0.0.1:4180 root@<host>
```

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

On NixOS, `/etc/tmpfiles.d` is a read-only symlink into the Nix store, so `install.sh` skips writing it. Add Docker 29+, the `/run/alloco` tmpfiles rules, and ports 80/443 to `configuration.nix` before running `install.sh`:

```nix
{ pkgs, ... }: {
  virtualisation.docker.enable = true;
  virtualisation.docker.package = pkgs.docker_29; # needs Docker Engine API 1.54+

  # Recreate alloco's runtime directories on boot (/run is tmpfs)
  systemd.tmpfiles.rules = [
    "d /run/alloco 0700 root root -"
    "d /run/alloco/gateway 0700 root root -"
  ];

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
