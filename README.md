<p align="center">
  <img alt="Alloco" src=".github/assets/alloco-banner.svg" width="552" />
</p>

<p align="center">A simple management plane for your web apps and game servers. Because deploying software should be simple, secure and sweet.</p>

<p align="center">
  <a href="#install">Install</a> ·
  <a href="#manage-a-server">CLI</a> ·
  <a href="#connect-an-mcp-agent">MCP</a> ·
  <a href="#build">Build</a> ·
  <a href="#test">Test</a> ·
  <a href="#deploy-from-github-actions">GitHub Actions</a> ·
  <a href="#known-gaps">Known gaps</a>
</p>

<p align="center">
  <img alt="The Fleet page on desktop and phone: nine projects with their servers, CPU and memory" src=".github/assets/screenshots/fleet.webp" />
</p>

---

- **Fully containerized:** everything, Alloco included, runs in [containerd](https://containerd.io/) containers.
- **Game-server friendly:** live console, file manager, [YAML recipes](recipes/), and easy invites for friends.
- **Automatic HTTPS & DNS:** [Caddy](https://caddyserver.com/) with built-in [Cloudflare](https://www.cloudflare.com/) support for automatic domain management.
- **Secure by default:** isolated and restricted containers, isolated networks, per-org budgets and roles, encrypted secrets, and hardened workloads.
- **Batteries included:** Dockerfile builds from Git, scheduled local and S3 backups, and shareable file access.
- **AI-native:** practically all functionality is available to your agents via HTTP, CLI, and [MCP](https://modelcontextprotocol.io/).

> [!WARNING]
> `alloco` is in pre-alpha and can change in very breaking ways. Pay attention to the [release notes](https://github.com/xpdustry/alloco/releases).

## Install

### Server

Requires Linux 6.3+ with cgroup v2, containerd 2 with `runc` and `ctr`, curl and jq. The host also needs glibc 2.28+ for the `alloco` command. It works with systemd and with OpenRC. On NixOS, set `programs.nix-ld.enable = true` so that the command can run. Disk limits need the install root and containerd's storage on ext4 or XFS with project quotas. Run as root to install the latest release. Releases after `v2026.12.12` include an `install.sh` that always installs that same release. To install a specific one, replace `latest/download` with `download/<tag>`.

```sh
curl -fsSL https://github.com/xpdustry/alloco/releases/latest/download/install.sh | sudo bash -s -- --server
```

Forward the control plane over SSH and open the setup link printed by the installer:

```sh
ssh -L 4180:127.0.0.1:4180 root@<host>
```

The installer also puts the node's own `alloco` at `/srv/alloco/bin/alloco`, linked from `/usr/local/bin/alloco`. It is always the version the node runs: an update replaces it, and a rollback puts the previous one back. `alloco.node` beside it marks it as the node's, so a copy of the binary alone works as a standalone CLI.

```sh
sudo alloco recover doctor                # Check the node
sudo alloco recover logs                  # Read its whole log
sudo alloco node logs                     # Read its errors, and why it does not start
sudo alloco update status                 # See the last update
sudo alloco install --reconfigure --help  # Change its settings
```

On standard installations, Alloco uses `/run` for managed files that live outside a volume. If one of these files contains a secret, its host directory must be on tmpfs or ramfs. Check **Node → Health** after upgrading. The old `<install-root>/managed` directory may contain plaintext secrets. Remove it only after all affected servers have restarted with the new mounts and you no longer need to roll back.

#### Moving a node from Docker to containerd

Releases up to `v2026.12.12` ran on Docker. This release requires containerd. Run `install.sh`: it prints the commands that stop the node, copy its database and gateway certificates, and remove its Docker containers. Run them in order, then run `install.sh` again with `--reconfigure`. Volumes, settings, backups and certificates stay.

- **Images built from Git must be built again.** They were only in Docker's image store. A server that uses one cannot start until you build it again in **Project → Builds** and deploy the new build. Images from a registry are pulled as usual.
- **Keep the `data.docker-*` copy until you no longer need to go back.** This release changes the database, and older releases refuse to start on it.

#### Shipping server logs

Grafana Alloy can read the output of every server, of the gateway and of Git builds, with the builds' secrets masked. Alloco tells it where each log is, and labels it with `service_name` (`organisation/project/server`, `organisation/project/build` or `alloco/gateway`), `kind` (`server`, `build` or `gateway`), `organisation`, `project`, `server` and `server_id`. Names are the ones from when the container was made. Use `server_id` in queries that must survive a rename:

```alloy
discovery.file "alloco" {
  files = ["/srv/alloco/engine/log-targets/*.json"]
}
local.file_match "alloco" {
  path_targets = discovery.file.alloco.targets
}
loki.source.file "alloco" {
  targets    = local.file_match.alloco.targets
  forward_to = [loki.process.alloco.receiver]
}
loki.process "alloco" {
  stage.cri { }
  stage.label_drop {
    values = ["filename"]
  }
  forward_to = [loki.write.default.receiver]
}
```

Server output can contain secrets, so only root can read it. If Alloy runs as another user, run `systemctl edit alloy` and add `AmbientCapabilities=CAP_DAC_READ_SEARCH` under `[Service]`. Alloy can then read every file on the host, but not change any.

### CLI

Run this on the machine you manage Alloco from. The CLI installs to `~/.local/bin/alloco` without sudo, containerd or Bun.

```sh
curl -fsSL https://github.com/xpdustry/alloco/releases/latest/download/install.sh | bash -s -- --cli
```

Requires Linux x64 or arm64 with glibc 2.28+, curl and `sha256sum`. Make sure `~/.local/bin` is on your `PATH`.

```sh
alloco --version
alloco --server https://alloco.example.com health
alloco self-update --check   # Check for a newer CLI
alloco self-update           # Update the CLI
```

Set `ALLOCO_NO_UPDATE_CHECK=1` to disable the daily update notice. Set `ALLOCO_RELEASES_URL` to use an HTTPS release mirror for CLI updates.

### Nix

On Linux x64 and arm64, run or build the CLI from a checkout with [Nix](https://nixos.org/). It supplies Bun and the dependencies.

```sh
nix run . -- --help
nix build
./result/bin/alloco --version
```

Update the checkout and rebuild to upgrade the Nix package.

## Manage a server

Sign in with your panel username. The CLI prompts for your password.

```sh
alloco auth login --server https://alloco.example.com --username NAME
```

The CLI calls servers `units`. Use the IDs from each list in the next command.

```sh
alloco project list
alloco unit list --project prj_k7m4t9
alloco unit get unt_t9wsab
alloco unit runs unt_t9wsab
alloco unit logs unt_t9wsab  # Latest run with output
```

Commands wait for the work they start. Use `--no-wait` to return when the node accepts a change, or `--timeout 5m` to limit the wait. If you stop waiting, the node keeps working. Follow an operation with `alloco operation wait OPERATION_ID`. For a start or restart, check `alloco unit get UNIT_ID`.

### Connect to a private port

To reach a web app listening on port 80, run the following command and open [127.0.0.1:8080](http://127.0.0.1:8080).

```sh
alloco unit forward unt_t9wsab 8080:80
```

The first port is local. The second must be a TCP port declared by the running server. You need `network.forward` (Connect to private ports) on that server. Press Ctrl-C to stop forwarding. The command keeps listening through a short node restart and exits after 30 seconds without reaching the node.

Alloco forwards TCP bytes unchanged, including the HTTP `Host` and `Origin` headers. Some browser apps redirect or reject requests unless the local URL matches their configured origin (scheme, hostname and port).

### Set variables and secrets

```sh
# A new secret: the node makes it up and does not return it
alloco variable set --unit unt_t9wsab DB_PASSWORD --generate
# A secret you already have: from a file (- for stdin) or an environment variable
alloco variable set --unit unt_t9wsab API_KEY --secret --value-file ./api-key
alloco variable set --unit unt_t9wsab API_KEY --secret --value-env API_KEY
```

`--generate` refuses to replace an existing variable unless you pass its `--revision`. Do not pass a secret as an argument: other users of the machine, shell history and agent transcripts can see it. Flags made for secrets refuse one. `unit exec --env KEY` reads `$KEY` instead of taking `KEY=value`.

Import a whole file:

```sh
alloco variable set --unit unt_t9wsab --dotenv .env
alloco variable set --unit unt_t9wsab --dotenv .env.secrets --secret
```

Each file is applied in one change. Existing secrets stay secret. Use single quotes for literal dollar signs and quote values that start with `#`. Restart a running server to pick up new values.

## Connect an MCP agent

### Over stdio

Use stdio for a local node or an SSH tunnel. Run this on the agent's machine with the panel URL it can reach.

```sh
alloco mcp setup --url http://127.0.0.1:4180
```

Open the printed link, enter the code within 10 minutes and review the permissions. **Approval replaces the stored CLI login on that machine.** Check the identity with `alloco auth whoami`, then configure the agent to run `alloco mcp` over stdio.

### Over HTTP

Create a token in the panel under **Account & tokens → Agent tokens**. Print the client configuration without changing your CLI login.

```sh
alloco mcp setup --http --url https://alloco.example.com
```

For Claude Code, Codex and Cursor, set `ALLOCO_MCP_BEARER` in the client's environment. VS Code prompts for the token. Each request to `https://alloco.example.com/v1/mcp` needs the same bearer token that opened the session.

## Build

Requires [Bun](https://bun.sh/) 1.5.0 or later.

```sh
bun install

# Local dev (panel on :5173 + fake node on :4180, auto-signed in)
bun run dev

# Build the panel and the alloco binary (CLI and `alloco serve`) with its checksum in dist
bun run build

# Build the container images (needs Docker on the development machine)
bun run build:image
bun run build:gateway
```

## Test

```sh
bun run check        # format, recipe schema check, lint, typecheck, fallow, and unit tests
bun run test         # unit tests
bun run test:deep    # crash sweeps, property tests, and model checks
bun run test:e2e     # Playwright panel smoke tests
bun run test:containerd # live labs, as root on a disposable VM set up by packages/labs/src/containerd/provision.sh
bun run test:recipes # run built-in recipes against live upstreams
bun run mutate --since origin/master  # mutation-test the lines a branch changed
```

## Deploy from GitHub Actions

Use the [`xpdustry/alloco` action](action.yml) on Linux x64 or arm64 runners to install the matching CLI release and deploy a server, waiting until it is ready.

| How your app ships               | Inputs                | Token grants                                                                                           |
| -------------------------------- | --------------------- | ------------------------------------------------------------------------------------------------------ |
| Moving registry tag (`app:main`) | `unit`                | `power.update:<unit>`                                                                                  |
| Tag per commit (`app:<sha>`)     | `unit`, `image`       | `power.control:<unit>`, `settings.write:<unit>`, `servers.custom:<project>`                            |
| Git build on the node            | `unit`, `build: true` | `power.control:<unit>`, `settings.write:<unit>`, `settings.read:<project>`, `servers.custom:<project>` |

A moving tag needs the least privilege (`power.update` permits redeploying, updating and reinstalling that server, without stopping it or editing settings). `image` and `build: true` need `servers.custom` on the project (custom images and Git builds run arbitrary code inside the server's runtime environment); direct access to stored secrets still requires `secrets.manage`. For `build: true`, deploy the server from Git once in the panel first so the action can reuse its repository, Dockerfile, integration and build arguments on the node.

1. Mint a token with only the grants above:

   ```sh
   # Moving tag
   alloco token mint --name github-myapp --grant power.update:unt_k7m4t9 --expires-at 365d

   # Immutable image tag (also add --grant settings.read:prj_r8hj3r for build: true)
   alloco token mint --name github-myapp \
     --grant power.control:unt_k7m4t9 \
     --grant settings.write:unt_k7m4t9 \
     --grant servers.custom:prj_r8hj3r \
     --expires-at 365d
   ```

2. Save `ALLOCO_TOKEN` as a secret and `ALLOCO_URL` and `ALLOCO_UNIT` as variables in your repository (or deploy environment, e.g. `production`).
3. Add a deploy job pinned to a release commit SHA:

   ```yaml
   deploy:
     needs: image
     if: github.ref == 'refs/heads/master'
     runs-on: ubuntu-latest
     timeout-minutes: 20
     environment:
       name: production
       url: ${{ steps.deploy.outputs.url }}
     concurrency:
       group: deploy-production
       cancel-in-progress: false
     permissions: {}
     steps:
       - id: deploy
         uses: xpdustry/alloco@<commit-sha> # vYYYY.M.N
         with:
           url: ${{ vars.ALLOCO_URL }}
           token: ${{ secrets.ALLOCO_TOKEN }}
           unit: ${{ vars.ALLOCO_UNIT }}
           # Pick one, or omit both for a moving registry tag:
           image: ghcr.io/${{ github.repository }}:${{ github.sha }}
           # build: true
   ```

- **Optional inputs:** `ref` (default `github.sha`, for `build: true`), `timeout` (default `15m` per step), and `version` (`vYYYY.M.N`, `latest`, or `preinstalled`).
- **Outputs:** `version`, `build-id`, `image`, and `url` (the server's primary HTTP domain as `https://…`, when it has one).
- **CLI-only mode:** Omit `unit` to only install the CLI and export `ALLOCO_URL` for later steps.

## Known gaps

- Nested volumes aren't supported yet.
