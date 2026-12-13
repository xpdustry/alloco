# Standalone CLI

Control an Alloco node from your own machine with one executable. You don’t need Node.js or Docker.

The Linux x64 and arm64 binaries require glibc 2.28 or newer, `libstdc++` and `libatomic`. On minimal systems you may need to install `libatomic`. Alpine is unsupported.

```sh
sudo apt install libatomic1   # Debian, Ubuntu
sudo dnf install libatomic    # Fedora, RHEL
```

A node already has its own `alloco`, inside its image. You do not need this one there.

## Install

```sh
case $(uname -m) in
  x86_64) arch=x64 ;;
  aarch64) arch=arm64 ;;
  *) echo "Unsupported architecture" >&2; exit 1 ;;
esac
cd "$(mktemp -d)"
curl -fsSLO "https://github.com/xpdustry/alloco/releases/latest/download/alloco-linux-$arch"
curl -fsSLO "https://github.com/xpdustry/alloco/releases/latest/download/alloco-linux-$arch.sha256"
sha256sum -c "alloco-linux-$arch.sha256" &&
  install -D -m 0755 "alloco-linux-$arch" ~/.local/bin/alloco
```

`~/.local/bin` must be on your `PATH`. If `command -v alloco` already names another `alloco`, install this one under another name. Updates follow the file you launch.

```sh
alloco --version
alloco --server https://alloco.example.com health
alloco --help
```

## Connect an MCP agent

On the machine that runs the agent, start setup.

```sh
alloco mcp setup --url https://alloco.example.com
```

Open the printed link, sign in and enter the code within 10 minutes. Check the request, choose the scopes and expiry, then approve. Only approve a setup you started. The command replaces the local CLI login when it collects the token. If the node restarts before approval, run setup again.

Configure your MCP client to launch `alloco` with the argument `mcp` over stdio. Check the active identity with `alloco auth whoami`. Node health needs Node read, which you can add during setup. Tokens minted with `alloco token mint` default to 30 days. Use `--never` only when you intend to manage revocation yourself.

For managed files, use `alloco_managed_files_list` to find the file, `alloco_managed_file_get` to read the stored template and `alloco_managed_files_edit` to create, update or delete it. Updates and deletes require the revision you read. If it changed, read the file again before editing. Alloco writes the template when the server starts.

## Update

```sh
alloco self-update --check   # only say whether a newer version is out
alloco self-update           # install it
```

`self-update` downloads the latest release for your architecture, checks its SHA-256, runs it once, then swaps it in. If any step fails, the binary you have stays as it was. It needs write access to the binary's directory, so use `sudo` if you installed it system-wide.

It replaces only the file it runs from. To update the node, use the panel or `alloco update`.

The checksum comes from the same GitHub release as the binary. It catches damaged or mixed-up downloads. It cannot detect a compromised release.

### Notice

Once a day at most, after a command succeeds in a terminal, `alloco` asks GitHub for the latest version and prints one line if yours is older. It never installs anything by itself, and stays silent in scripts, in CI, with `--json` and for `alloco mcp`.

| Variable                   |                                                                                  |
| -------------------------- | -------------------------------------------------------------------------------- |
| `ALLOCO_NO_UPDATE_CHECK=1` | Turns the notice off                                                             |
| `ALLOCO_RELEASES_URL`      | A mirror laid out like `https://github.com/xpdustry/alloco/releases`, over HTTPS |

## Build

```sh
node packages/server/src/app/BuildCli.ts --version 1.2.3 --out-dir dist-cli
```

This writes `alloco-linux-x64` or `alloco-linux-arm64`, whichever the machine is, and its `.sha256`. The binary embeds the Node.js that runs the script, which must be an official build from [nodejs.org](https://nodejs.org/en/download). With one from Nix or a distribution, point `--node` at an official `node` instead.
