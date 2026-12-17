# Alloco GitHub Action

Deploy a server from GitHub Actions and wait until it is ready. The job fails if the build, the image or the server's readiness check fails.

The action installs the CLI release that matches the action's own version, then runs one of three deploys:

| Your app ships as                                      | Set                   | The action runs                                                   | The token needs                             |
| ------------------------------------------------------ | --------------------- | ----------------------------------------------------------------- | ------------------------------------------- |
| A moving registry tag, such as `ghcr.io/me/app:master` | `unit`                | `unit redeploy`: pull the tag again, restart if it moved          | `power:write:unt_…`                         |
| A tag per commit, such as `ghcr.io/me/app:<sha>`       | `unit`, `image`       | `unit edit --image`, then `unit restart`                          | `power:write:unt_…` and `config:full:prj_…` |
| A Git build on the node                                | `unit`, `build: true` | `build create` at `ref`, `unit edit --build`, then `unit restart` | `power:write:unt_…` and `config:full:prj_…` |

A moving tag needs the least privilege. Whoever steals that token can start, stop, restart and redeploy that one server, but cannot change what it runs. Switching images or building from Git needs Configuration full on the project, because a custom image can run any code. Such a token can also change the project's other custom servers. Give it its own project if that matters.

## Set up

1. Find the server's ID with `alloco unit list --project prj_…`.
2. Mint a token with only the grants from the table above:

   ```sh
   alloco token mint --name github-myapp --grant power:write:unt_k7m4t9 --expires-at 365d
   ```

   For an image or Git deploy, also add `--grant config:full:prj_r8hj3r`. A token can never hold more than the account that minted it.

3. In the GitHub repository, save the secret as `ALLOCO_TOKEN`. Better still, save it in an environment such as `production` so that only deploy jobs can read it. Save the node's URL as the variable `ALLOCO_URL`.

## Example

Deploy after the image is pushed, one deploy at a time:

```yaml
deploy:
  needs: image
  if: github.ref == 'refs/heads/master'
  runs-on: ubuntu-latest
  timeout-minutes: 20
  environment: production
  concurrency:
    group: deploy-production
    cancel-in-progress: false
  permissions: {}
  steps:
    - uses: xpdustry/alloco@<commit-sha> # vYYYY.M.N
      with:
        url: ${{ vars.ALLOCO_URL }}
        token: ${{ secrets.ALLOCO_TOKEN }}
        unit: unt_k7m4t9
        # Pick one, or neither to pull a moving tag again:
        image: ghcr.io/${{ github.repository }}:${{ github.sha }}
        # build: true
```

Pin the action to a release's commit SHA, or to its tag. Either way, it installs that release's CLI, verified by checksum. Unpinned (`@master`), it installs the latest release and warns.

The image must be one the node can pull. For a private registry, add a registry integration to the organisation.

`build: true` builds the server's current Git build again at `ref` (default: the commit that triggered the workflow). It keeps that build's repository, context, Dockerfile, integration and arguments, secret ones included, so none of them pass through GitHub. Deploy the server from Git once in the panel first.

## Inputs

| Input     | Default              | Description                                                                                                        |
| --------- | -------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `url`     | required             | The node's URL. Also exported as `ALLOCO_URL` to later steps.                                                      |
| `token`   |                      | Agent token. Needed to deploy.                                                                                     |
| `unit`    |                      | Server to deploy (`unt_…`). Leave it empty to only install the CLI.                                                |
| `image`   |                      | Switch to this image, then restart.                                                                                |
| `build`   | `false`              | Build the server's Git build again at `ref`, then restart.                                                         |
| `ref`     | `github.sha`         | What `build` builds.                                                                                               |
| `timeout` | `15m`                | How long each step (build, switch, restart) may take before the job fails. The work itself carries on on the node. |
| `version` | the action's release | `vYYYY.M.N`, `latest`, or `preinstalled` to use an `alloco` already on `PATH`.                                     |

Outputs: `version` (the CLI's), `build-id` and `image` (what the server runs now, when the token can read it).

## Run other commands

Without `unit`, the action only installs the CLI. Pass the token to the steps that need it:

```yaml
- uses: xpdustry/alloco@<commit-sha> # vYYYY.M.N
  with:
    url: ${{ vars.ALLOCO_URL }}
- run: alloco variable set --unit unt_k7m4t9 --dotenv .env.production
  env:
    ALLOCO_TOKEN: ${{ secrets.ALLOCO_TOKEN }}
```

The action runs on Linux x64 and arm64 runners.
