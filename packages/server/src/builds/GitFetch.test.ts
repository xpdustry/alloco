import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";

import { Ids } from "@alloco/contract";
import * as Policy from "@alloco/runtime/engine/ContainerPolicy.ts";
import { afterEach, assert, describe, it } from "@effect/vitest";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";

import * as GitFetch from "./GitFetch.ts";

const COMMIT = "c".repeat(40);
const TOKEN = "ghp_secret";

/**
 * `git` as far as the script drives it: options skipped, every call logged, the tree answering as
 * `FAKE_TREE` says (`tree` or a file mode), and a checkout of a file and a script under the umask.
 */
const FAKE_GIT = String.raw`#!/bin/sh
printf '%s\n' "$*" >> "$FAKE_LOG"
while [ "$1" = -c ] || [ "$1" = --literal-pathspecs ]; do
  if [ "$1" = -c ]; then shift 2; else shift; fi
done
case $1 in
  init) mkdir -p "$3/.git" ;;
  ls-remote) printf '%s\trefs/heads/main\n' "$FAKE_COMMIT" ;;
  fetch)
    case " $* " in
      *" --no-write-fetch-head "*) ;;
      *) printf '%s\t\tbranch main\n' "$FAKE_COMMIT" > .git/FETCH_HEAD ;;
    esac
    ;;
  rev-parse) echo "$FAKE_COMMIT" ;;
  ls-tree)
    case $2 in
      *objecttype*) [ "$FAKE_TREE" = symlinked-context ] || echo tree ;;
      *) if [ "$FAKE_TREE" = symlinked-dockerfile ]; then echo 120000; else echo 100644; fi ;;
    esac
    ;;
  checkout)
    echo hello > index.js
    mkdir bin
    echo 'echo run' > bin/run
    chmod +x bin/run
    ;;
esac
`;

const dirs: Array<string> = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) NodeFS.rmSync(dir, { recursive: true, force: true });
});

/** Runs the fetch script with `/work` moved under a temporary directory and `git` faked. */
const run = (
  options: { readonly context?: string; readonly tree?: string; readonly token?: boolean } = {},
) => {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "alloco-fetch-"));
  dirs.push(root);
  const work = NodePath.join(root, "work");
  const bin = NodePath.join(root, "bin");
  NodeFS.mkdirSync(work, { mode: 0o700 });
  NodeFS.mkdirSync(bin);
  NodeFS.writeFileSync(NodePath.join(bin, "git"), FAKE_GIT, { mode: 0o755 });
  const request = GitFetch.fetchRequest(
    {
      id: Ids.BuildId.make(`bld_${"0".repeat(26)}`),
      repository: "https://github.com/acme/app",
      ref: "main",
      context: options.context ?? ".",
      dockerfile: "Dockerfile",
    },
    "alloco/alloco:test",
    "/srv/alloco/volumes/.builds/scratch/bld",
    "builds",
    options.token === true
      ? {
          url: "https://github.com/acme",
          secret: Redacted.make(`ci:${TOKEN}`),
          version: "sv_test",
        }
      : undefined,
  );
  const [script = ""] = request.command;
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(request.env ?? {})) {
    env[name] = typeof value === "string" ? value : Redacted.value(value.secret);
  }
  const log = NodePath.join(root, "calls");
  const ran = NodeChildProcess.spawnSync(
    "/bin/sh",
    ["-c", script.replaceAll("/work", work), "fetch"],
    {
      env: {
        ...env,
        // oxlint-disable-next-line effecttsgo/process-env -- prefer our stubs, then the host’s shell tools
        PATH: `${bin}:${NodeProcess.env["PATH"]}`,
        FAKE_LOG: log,
        FAKE_COMMIT: COMMIT,
        FAKE_TREE: options.tree ?? "",
      },
      encoding: "utf8",
    },
  );
  const calls = NodeFS.existsSync(log) ? NodeFS.readFileSync(log, "utf8") : "";
  return { ...ran, work, calls, secrets: Policy.secretsOf(request).map(Redacted.value) };
};

const modeOf = (path: string) => NodeFS.statSync(path).mode & 0o777;

describe("builds/GitFetch", () => {
  it("checks out the verified commit, readable by every user, with its .git", () => {
    const ran = run();
    assert.strictEqual(ran.status, 0, ran.stderr);
    assert.strictEqual(Option.getOrNull(GitFetch.commitOf(ran.stdout)), COMMIT);
    assert.include(ran.calls, `checkout -q --detach ${COMMIT}`);
    assert.include(ran.calls, "submodule -q update --init --recursive --depth 1");
    assert.include(ran.calls, "--unshallow --tags -- origin refs/heads/main");
    const src = NodePath.join(ran.work, "src");
    assert.isTrue(NodeFS.existsSync(NodePath.join(src, ".git")));
    assert.strictEqual(modeOf(src), 0o755);
    assert.strictEqual(modeOf(NodePath.join(src, "index.js")), 0o644);
    assert.strictEqual(modeOf(NodePath.join(src, "bin", "run")), 0o755);
  });

  it("holds every git that reaches a remote to HTTPS without redirects or hooks, and masks its token", () => {
    const ran = run({ token: true });
    assert.strictEqual(ran.status, 0, ran.stderr);
    assert.deepStrictEqual(ran.secrets, [TOKEN, `ci:${TOKEN}`]);
    const remote = ran.calls
      .split("\n")
      .filter((line) => / (?:ls-remote|fetch|checkout|submodule) /u.test(line));
    assert.lengthOf(remote, 5);
    for (const call of remote) {
      assert.include(call, "-c protocol.allow=never -c protocol.https.allow=always");
      assert.include(call, "-c http.followRedirects=false");
      assert.include(call, "-c core.hooksPath=/dev/null");
      assert.include(call, "-c credential.https://github.com/acme.helper=!f()");
      assert.include(call, "-c credential.helper= ");
      assert.notInclude(call, TOKEN, "the token stays in the environment");
    }
  });

  it.each([
    [{ context: "app", tree: "symlinked-context" }, "There is no directory app at"],
    [{ tree: "symlinked-dockerfile" }, "There is no Dockerfile at"],
  ] as const)("refuses %j, which could leave the checkout", (options, said) => {
    const ran = run(options);
    assert.notStrictEqual(ran.status, 0);
    assert.include(ran.stderr, said);
    assert.notInclude(ran.calls, " checkout ");
  });
});
