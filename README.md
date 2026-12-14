<p align="center">
  <img alt="Alloco" src=".github/assets/alloco-banner.svg" width="480" />
</p>

<p align="center">A simple PaaS for your web apps and game servers. Because deploying software should be sweet and tasteful.</p>

---

- **Fully containerized:** everything runs in Docker, with no host configuration needed.
- **Game-server friendly:** live console, file manager, YAML recipes, and easy invites for friends.
- **Automatic HTTPS & DNS:** Caddy with built-in Cloudflare support for automatic domain management.
- **Secure by default:** isolated and restricted containers, isolated networks, per-org budgets and roles, encrypted secrets, and hardened workloads.
- **Batteries included:** Docker Git builds, scheduled local and S3 backups, and shareable file access.
- **AI-native:** practically all functionality is available to your agents via HTTP, CLI, and MCP.

> [!WARNING]
> `alloco` is in alpha: the API is unstable and can change in breaking ways.

## Deploy

Requires Linux with cgroup v2 and Docker 29+. Run as root:

```sh
curl -fsSL https://github.com/xpdustry/alloco/releases/latest/download/install.sh | sudo bash
```

Forward the control plane over SSH and open the setup link printed by the installer:

```sh
ssh -L 4180:127.0.0.1:4180 root@<host>
```

## CLI

[Install the standalone Linux CLI](install/cli.md) to manage your node from another machine. Run `alloco self-update --check` to check for a newer CLI.

To [connect an MCP agent](install/cli.md#connect-an-mcp-agent), run `alloco mcp setup --url https://alloco.example.com` and approve its code in the panel.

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
```
