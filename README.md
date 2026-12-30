<p align="center">
  <img alt="Alloco" src=".github/assets/alloco-banner.svg" width="552" />
</p>

<p align="center">A simple management plane for your web apps and game servers. Because deploying software should be simple, secure and sweet.</p>

<p align="center">
  <a href="#install">Install</a> ·
  <a href="#manage-a-server">CLI</a> ·
  <a href="#connect-an-mcp-agent">MCP</a> ·
  <a href="#deploy-from-github-actions">GitHub Actions</a> ·
  <a href="#look-after-the-node">Node</a> ·
  <a href="#develop">Develop</a>
</p>

<p align="center">
  <img alt="The Fleet page on desktop and phone: nine projects with their servers, CPU and memory" src=".github/assets/screenshots/fleet.webp" />
</p>

---

- **Fully containerized:** everything, Alloco included, runs in [containerd](https://containerd.io/) containers.
- **Game-server friendly:** live console, file manager, [YAML recipes](recipes/), and easy invites for friends.
- **Automatic HTTPS & DNS:** [Caddy](https://caddyserver.com/) with built-in [Cloudflare](https://www.cloudflare.com/) support for automatic domain management.
- **Secure by default:** isolated containers and networks, per-org budgets and roles, and encrypted secrets.
- **Batteries included:** Dockerfile builds from Git, scheduled local and S3 backups, and shareable file access.
- **AI-native:** agents can run the whole node through the CLI and HTTP. [MCP](https://modelcontextprotocol.io/) covers everyday server work.

> [!WARNING]
> `alloco` is in pre-alpha and can change in very breaking ways. Pay attention to the [release notes](https://github.com/xpdustry/alloco/releases).

## Install

### Server

You need root on a Linux host with:

- Linux 6.3+ with cgroup v2, and glibc 2.28+
- containerd 2 with `runc` and `ctr`
- systemd or OpenRC, curl and jq
- For disk limits: ext4 or XFS with project quotas, for both `/srv/alloco` and containerd's storage
- On NixOS: `programs.nix-ld.enable = true`

```sh
curl -fsSL https://github.com/xpdustry/alloco/releases/latest/download/install.sh | sudo bash -s -- --server
```

The panel only listens on the host itself. Reach it over SSH from your computer, then open the setup link the installer printed:

```sh
ssh -L 4180:127.0.0.1:4180 root@<host>
```

**Save the master key somewhere else when the panel asks.** Without it, a backup cannot give you your secrets back.

To add a server, open a project and choose **New server**. Volumes inside other volumes are not supported yet.

### CLI

Manage your servers from a Linux x64 or arm64 machine. This installs `~/.local/bin/alloco`, without sudo. Update it later with `alloco update self`.

```sh
curl -fsSL https://github.com/xpdustry/alloco/releases/latest/download/install.sh | bash -s -- --cli
```

With [Nix](https://nixos.org/), run it from a checkout: `nix run . -- --help`.

## Manage a server

```sh
alloco auth login --server https://alloco.example.com --username NAME
```

The CLI calls servers `units`. Each list gives the IDs for the next command.

```sh
alloco project list
alloco unit list prj_k7m4t9
alloco unit get unt_t9wsab
alloco unit logs unt_t9wsab
alloco unit restart unt_t9wsab
```

Commands wait until the work is done. Add `--no-wait` to return at once. `alloco --help` lists the rest.

### Set variables and secrets

```sh
alloco variable set --unit unt_t9wsab MOTD "Hello"
alloco variable set --unit unt_t9wsab DB_PASSWORD --generate                       # Make up a new secret
alloco variable set --unit unt_t9wsab API_KEY --secret --value-file ./api-key      # Or --value-env NAME
alloco variable set --unit unt_t9wsab --dotenv .env.secrets --secret               # Import a whole file
```

Restart the server to use the new values. Never type a secret into a command: other users, your shell history and AI agents can see it.

Alloco replaces secrets with `[alloco_secret]` in the output of servers and builds. It cannot hide very short ones, ones the server encodes in an unusual way, or ones in files, backups and URLs.

## Connect an MCP agent

On the agent's machine, run this and open the link it prints. **It replaces the CLI login on that machine.**

```sh
alloco mcp setup --url https://alloco.example.com
```

Then set the agent to run `alloco mcp`.

To connect over HTTP instead, create a token under **Account & tokens → Agent tokens** and print the configuration for your client:

```sh
alloco mcp setup --http --url https://alloco.example.com
```

## Deploy from GitHub Actions

The [`xpdustry/alloco` action](action.yml) deploys a server and waits until it is ready.

```yaml
- uses: xpdustry/alloco@<commit-sha> # The release your node runs
  with:
    url: ${{ vars.ALLOCO_URL }}
    token: ${{ secrets.ALLOCO_TOKEN }}
    unit: ${{ vars.ALLOCO_UNIT }}
```

This pulls the server's image tag again. The action can also deploy a new image tag or build from Git. [`action.yml`](action.yml) lists its inputs and the permissions its token needs.

## Look after the node

Update Alloco under **Node → System** or with `alloco update node`, and see problems under **Node → Health**. When the panel does not open, run these on the host:

```sh
sudo alloco recover doctor                # Find problems
sudo alloco node logs                     # See why it does not start
sudo alloco recover restore-db            # List the database backups to restore
sudo alloco recover logs                  # Read the whole log
sudo alloco install --reconfigure --help  # Change the install settings
```

### Block visitors with CrowdSec

The gateway can refuse the visitors that [CrowdSec](https://docs.crowdsec.net/) bans. The panel's domain is left out unless you turn that on. On the host, run `cscli collections install crowdsecurity/caddy`, then let CrowdSec read the gateway's log with `/etc/crowdsec/acquis.d/alloco.yaml`:

```yaml
filenames: [/srv/alloco/logs/gateway/access.log]
labels: { type: caddy }
```

Restart CrowdSec, run `cscli bouncers add alloco`, and enter the key under **Node → System → CrowdSec**. **Node → Health** says whether it works.

CrowdSec's [AppSec](https://docs.crowdsec.net/docs/appsec/intro) can also inspect each request and block known attacks. Run `cscli collections install crowdsecurity/appsec-virtual-patching crowdsecurity/appsec-generic-rules`, add `/etc/crowdsec/acquis.d/appsec.yaml`, restart CrowdSec, and enter `http://127.0.0.1:7422` as the AppSec address:

```yaml
source: appsec
listen_addr: 127.0.0.1:7422
appsec_config: crowdsecurity/appsec-default
labels: { type: appsec }
```

### Send logs to Grafana

[Grafana Alloy](https://grafana.com/docs/alloy/) can read the logs of every server and build, and of the gateway. Add this to its configuration, and point the last line to your own destination:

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

Each line is labelled with its `organisation`, `project`, `server` and `server_id`. Only `server_id` stays the same after a rename.

The logs belong to root. If Alloy runs as another user, run `systemctl edit alloy` and add `AmbientCapabilities=CAP_DAC_READ_SEARCH` under `[Service]`. **Alloy can then read every file on the host.**

## Develop

Requires [Bun](https://bun.sh/) 1.5.0 or later.

```sh
bun install
bun run dev    # Panel on :5173 with a fake node, signed in
bun run check  # Static checks and unit tests
bun run build  # The panel and the alloco binary, in dist
```

[AGENTS.md](AGENTS.md) has a map of the code and the other tests.
