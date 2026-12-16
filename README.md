<p align="center">
  <img alt="Alloco" src=".github/assets/alloco-banner.svg" width="552" />
</p>

<p align="center">A simple PaaS for your web apps and game servers. Because deploying software should be sweet and tasteful.</p>

<p align="center">
  <a href="#install">Install</a> ·
  <a href="#manage-a-server">CLI</a> ·
  <a href="#connect-an-mcp-agent">MCP</a> ·
  <a href="#build">Build</a> ·
  <a href="#test">Test</a>
</p>

<p align="center">
  <img alt="The Fleet page on desktop and phone: nine projects with their servers, CPU and memory" src=".github/assets/screenshots/fleet.webp" />
</p>

---

- **Fully containerized:** everything runs in Docker, with no host configuration needed.
- **Game-server friendly:** live console, file manager, YAML recipes, and easy invites for friends.
- **Automatic HTTPS & DNS:** Caddy with built-in Cloudflare support for automatic domain management.
- **Secure by default:** isolated and restricted containers, isolated networks, per-org budgets and roles, encrypted secrets, and hardened workloads.
- **Batteries included:** Docker Git builds, scheduled local and S3 backups, and shareable file access.
- **AI-native:** practically all functionality is available to your agents via HTTP, CLI, and MCP.

<p align="center">
  <img alt="A Mindustry server's overview on desktop and phone: live metrics and its console" src=".github/assets/screenshots/server.webp" />
  <img alt="Editing the server's config.yaml on desktop and phone" src=".github/assets/screenshots/files.webp" />
  <img alt="The server console answering commands on desktop and phone" src=".github/assets/screenshots/console.webp" />
</p>

> [!WARNING]
> `alloco` is in alpha: the API is unstable and can change in breaking ways.

## Install

### Server

Requires Linux with cgroup v2, Docker 29+, curl and jq. Run as root to install the latest release.

```sh
curl -fsSL https://github.com/xpdustry/alloco/releases/latest/download/install.sh | sudo bash -s -- --server
```

Forward the control plane over SSH and open the setup link printed by the installer:

```sh
ssh -L 4180:127.0.0.1:4180 root@<host>
```

On standard installations, Alloco uses `/run` for managed files that live outside a volume. If one of these files contains a secret, its host directory must be on tmpfs or ramfs. Check **Node → Health** after upgrading. The old `<install-root>/managed` directory may contain plaintext secrets. Remove it only after all affected servers have restarted with the new mounts and you no longer need to roll back.

### CLI

Run this on the machine you manage Alloco from. The CLI installs to `~/.local/bin/alloco` without sudo, Docker or Node.js.

```sh
curl -fsSL https://github.com/xpdustry/alloco/releases/latest/download/install.sh | bash -s -- --cli
```

Requires Linux x64 or arm64 with glibc 2.28+, `libstdc++`, `libatomic`, curl and `sha256sum`. Make sure `~/.local/bin` is on your `PATH`.

```sh
alloco --version
alloco --server https://alloco.example.com health
alloco self-update --check   # Check for a newer CLI
alloco self-update           # Update the CLI
```

Set `ALLOCO_NO_UPDATE_CHECK=1` to disable the daily update notice. Set `ALLOCO_RELEASES_URL` to use an HTTPS release mirror for CLI updates.

### Nix

On Linux x64 and arm64, run or build the CLI from a checkout. Nix supplies Node.js and the dependencies.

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

The first port is local. The second must be a TCP port declared by the running server. You need Network write on that server. Some apps redirect to their configured URL. Press Ctrl-C to stop forwarding.

### Import variables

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

Create a token in the panel under **Account → Agent tokens**. Print the client configuration without changing your CLI login.

```sh
alloco mcp setup --http --url https://alloco.example.com
```

For Claude Code, Codex and Cursor, set `ALLOCO_MCP_BEARER` in the client's environment. VS Code prompts for the token. Each request to `https://alloco.example.com/v1/mcp` needs the same bearer token that opened the session.

## Build

Requires Node 26 and pnpm (`packageManager` in `package.json`).

```sh
pnpm install

# Local dev (panel on :5173 + fake node on :4180, auto-signed in)
pnpm dev

# Build panel and server bundle
pnpm build

# Build Docker images
pnpm build:image
pnpm build:gateway

# Build the standalone CLI and checksum in dist/cli
pnpm build:cli
```

## Panel design

Run `pnpm dev:panel` and open [the component playground](http://127.0.0.1:5173/design.html).
It uses local examples and needs no running node. The [panel design guide](packages/panel/DESIGN.md)
maps interface decisions to the shared components.

## Test

```sh
pnpm check        # format, OpenAPI check, lint, typecheck, fallow, and unit tests
pnpm test         # unit tests
pnpm test:deep    # crash sweeps, property tests, and model checks
pnpm test:e2e     # Playwright panel smoke tests
pnpm test:docker  # live Docker-in-Docker labs
pnpm test:recipes # run built-in recipes against live upstreams
```

For quick feedback, run a test file or ask Vitest which tests import your edits.

```sh
pnpm test Exit.test.ts
pnpm exec vitest run --changed  # include deep tests too
pnpm test:docker -- Snapshots.docker.test.ts
```

Vitest can't see every dependency. After editing a fixture, installer or subprocess,
run the suite that uses it. `pnpm check:static` runs the source checks without tests.

On pull requests, **Plan** shows the suites selected for the whole PR. A follow-up
push can reuse a successful full suite from the previous head for up to a day if
its tested tree matched that head. Choose **Re-run all jobs** to ignore previous results.
Use **Run workflow** on CI for a full run. CI also runs in full on non-docs pushes
to master and before releases.
