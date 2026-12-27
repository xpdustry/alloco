---
name: deploy-from-github-actions
description: Set up a GitHub Actions workflow to deploy a server to Alloco with the xpdustry/alloco action and least-privilege agent token grants.
---

Set up a GitHub Actions workflow that deploys a server to Alloco with `xpdustry/alloco`.

## 1. Inspect the target server

- Call `alloco_overview` to find the organisation, project (`prj_…`) and server (`unt_…`).
- Call `alloco_unit_get` on that server to inspect `unit.config.process` and see whether it runs a registry image or a Git build.
- For a private container registry, call `alloco_integrations_list` to confirm the organisation has a matching registry integration.

## 2. Pick a deploy mode

Prefer the least-privileged mode that fits how the repository ships:

| Mode                                                | Action inputs                                                | What it runs                                                                                                                                                                     | Token grants needed                                                                                    |
| --------------------------------------------------- | ------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| Moving registry tag (e.g. `ghcr.io/org/app:master`) | `unit` only                                                  | `alloco unit deploy` (pulls tag again; restarts and waits for readiness if digest moved)                                                                                         | `power.update:<unit>`                                                                                  |
| Immutable image tag (e.g. `ghcr.io/org/app:<sha>`)  | `unit`, `image`                                              | `alloco unit deploy --image`                                                                                                                                                     | `power.update:<unit>`, `settings.write:<unit>`, `servers.custom:<project>`                             |
| Git build on the node                               | `unit`, `build: true` (optional `ref`, default `github.sha`) | `alloco build create` at `ref` (reusing repo, context, Dockerfile, integration and on-node build args, secrets included), `alloco unit edit --build`, then `alloco unit restart` | `power.control:<unit>`, `settings.write:<unit>`, `settings.read:<project>`, `servers.custom:<project>` |
| CLI only                                            | omit `unit`                                                  | Installs `alloco` on `PATH` and exports `ALLOCO_URL` for later steps (pass `ALLOCO_TOKEN` per step)                                                                              | Whatever those commands need                                                                           |

Rules:

- Never set both `image` and `build: true`.
- Never hardcode the unit ID in the committed workflow file; pass it via `${{ vars.ALLOCO_UNIT }}` (or `${{ secrets.ALLOCO_UNIT }}` if it should also be masked in public workflow logs).
- `image` requires a server that runs a registry image already. It cannot switch one that runs a Git build.
- `build: true` requires the server to have been deployed from Git once already (e.g. from the panel or via `alloco_build_create` + `alloco_unit_edit`), because the action clones the previous build's source and arguments on the node.
- Direct reads/edits of stored secrets require `secrets.manage`, though `servers.custom` runs custom images or Git builds with the server's runtime environment—give the app its own project if isolating custom workloads matters.

## 3. Pin the action to a release commit SHA

Pin `uses: xpdustry/alloco@<commit-sha> # vYYYY.M.N` to a published release commit SHA (or its release tag). The action installs that release's `alloco` CLI binary and verifies its SHA-256 checksum. Update the action and the node together, because one release may not work with another.

Look up the latest release tag and its commit SHA:

```sh
tag=$(gh release list --repo xpdustry/alloco --exclude-drafts --exclude-pre-releases --limit 1 --json tagName --jq '.[0].tagName')
sha=$(git ls-remote --tags https://github.com/xpdustry/alloco.git "refs/tags/$tag^{}" "refs/tags/$tag" | tail -n 1 | cut -f1)
echo "xpdustry/alloco@$sha # $tag"
```

## 4. Add the workflow job

The action runs on Linux x64 and arm64 runners. Keep deploys serialised (`cancel-in-progress: false`), drop `GITHUB_TOKEN` permissions (`permissions: {}`), and scope secrets and variables to a deploy environment such as `production`:

```yaml
deploy:
  needs: image # omit if using build: true without a prior build job
  if: github.ref == 'refs/heads/master'
  runs-on: ubuntu-latest
  timeout-minutes: 20
  environment:
    name: production
    url: ${{ steps.deploy.outputs.url }} # omit on public repos if the hostname is private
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

- **Optional inputs:** `ref` (default `github.sha`, used with `build: true`), `timeout` (default `15m`, bounds each step individually while work keeps running on the node), and `version` (`vYYYY.M.N`, `latest`, or `preinstalled`).
- **Outputs:** `version` (installed CLI), `build-id` (when `build: true`), `image` (running digest or image when the token can read process settings), and `url` (the server's primary HTTP domain as `https://…`, when it has one).
- **CLI-only mode:** Omit `unit` to only install the CLI and export `ALLOCO_URL` for later steps.

## 5. Make failures visible and reversible

- **Set a readiness check.** Read `unit.config.process.readiness`. With `running`, the default, the job only sees a server that crashes in its first 10 seconds. A server that hangs passes. Prefer `http`, `tcp` or `docker`, with a `timeoutSeconds` the app starts well within: the job fails once it passes.
- **A stopped server stays stopped.** So does one that waits for others in its `startsAfter`. The job passes with a warning, because nothing checked the new image.
- **A failed deploy is not rolled back.** If the image was pulled, it stays on the server. Go back with `alloco unit deploy <unit> --undo` or **Undo** in the panel, which returns to the last image that was ready, if there is one.
- **An undo does not restore volumes.** If the new version migrated its database, the older one may not be able to read it. For such an app, back up first with a step that runs `alloco backup create <volume>`. That token also needs `files.write:<unit>` and `power.control:<unit>`.

## 6. Mint the token and configure GitHub

Minting agent tokens is person-only (MCP tokens cannot mint tokens). Give the user the exact command for the chosen mode, or point them to **Account & tokens → Agent tokens** in the panel:

```sh
# Moving tag
alloco token mint --name github-<app> \
  --grant power.update:<unit> \
  --expires-at 365d

# Immutable image tag
alloco token mint --name github-<app> \
  --grant power.update:<unit> \
  --grant settings.write:<unit> \
  --grant servers.custom:<project> \
  --expires-at 365d

# Git build on the node (adds settings.read on the project)
alloco token mint --name github-<app> \
  --grant power.control:<unit> \
  --grant settings.write:<unit> \
  --grant settings.read:<project> \
  --grant servers.custom:<project> \
  --expires-at 365d
```

Then have them save (in the `production` environment if used, otherwise the repository):

- Secret `ALLOCO_TOKEN`
- Variable `ALLOCO_URL` set to the node's HTTPS URL
- Variable `ALLOCO_UNIT` set to the server ID (`unt_…`)
