import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";

import { Ids } from "@alloco/contract";
import * as Policy from "@alloco/runtime/engine/ContainerPolicy.ts";
import { afterEach, assert, describe, it } from "@effect/vitest";
import * as Redacted from "effect/Redacted";

import * as FetchScript from "./FetchScript.ts";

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

/** `timeout` that says the remote never answered. */
const SILENT_TIMEOUT = String.raw`#!/bin/sh
printf 'timeout %s\n' "$*" >> "$FAKE_LOG"
exit 124
`;

const dirs: Array<string> = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) NodeFS.rmSync(dir, { recursive: true, force: true });
});

const tool = (dir: string, name: string, text: string) => {
  NodeFS.writeFileSync(NodePath.join(dir, name), text, { mode: 0o755 });
};

/** Runs the fetch script with `/work` moved under a temporary directory and `git` faked. */
const run = (
  tools: Readonly<Record<string, string>>,
  options: { readonly context?: string; readonly tree?: string; readonly token?: boolean } = {},
) => {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "alloco-fetch-"));
  dirs.push(root);
  const work = NodePath.join(root, "work");
  const bin = NodePath.join(root, "bin");
  NodeFS.mkdirSync(work, { mode: 0o700 });
  NodeFS.mkdirSync(bin);
  for (const [name, text] of Object.entries(tools)) tool(bin, name, text);
  const request = FetchScript.fetchRequest(
    {
      buildId: Ids.BuildId.make(`bld_${"0".repeat(26)}`),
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

describe("builds/FetchScript", () => {
  it("has its credential masked, whole and as a token", () => {
    assert.deepStrictEqual(run({ git: FAKE_GIT }, { token: true }).secrets, [TOKEN, `ci:${TOKEN}`]);
    assert.deepStrictEqual(run({ git: FAKE_GIT }).secrets, []);
  });

  it("checks the commit out readable by every user, with its .git", () => {
    const ran = run({ git: FAKE_GIT });
    assert.strictEqual(ran.status, 0, ran.stderr);
    assert.include(ran.stdout, `${FetchScript.COMMIT_PREFIX}${COMMIT}`);
    const src = NodePath.join(ran.work, "src");
    assert.strictEqual(modeOf(src), 0o755);
    assert.isTrue(NodeFS.existsSync(NodePath.join(src, ".git")));
    assert.strictEqual(modeOf(NodePath.join(src, "index.js")), 0o644);
    assert.strictEqual(modeOf(NodePath.join(src, "bin")), 0o755);
    assert.strictEqual(modeOf(NodePath.join(src, "bin", "run")), 0o755);
    assert.deepStrictEqual(NodeFS.readdirSync(ran.work), ["src"]);
  });

  it("verifies the wanted ref alone before history and tags, then checks out that commit", () => {
    const ran = run({ git: FAKE_GIT });
    assert.strictEqual(ran.status, 0, ran.stderr);
    const order = ran.calls
      .split("\n")
      .filter((line) => / (?:fetch|ls-tree|checkout|submodule) /u.test(line))
      .map((line) => {
        if (line.includes(" ls-tree ")) return "ls-tree";
        if (line.includes(" checkout "))
          return `checkout ${line.slice(line.indexOf(" checkout ") + 10)}`;
        if (line.includes(" submodule ")) return line.slice(line.indexOf(" submodule ") + 1);
        return line.includes("--no-write-fetch-head") ? "history" : "fetch";
      });
    assert.deepStrictEqual(order, [
      "fetch",
      "ls-tree",
      "history",
      `checkout -q --detach ${COMMIT}`,
      "submodule -q update --init --recursive --depth 1",
    ]);
    const [history = ""] = ran.calls
      .split("\n")
      .filter((line) => line.includes("--no-write-fetch-head"));
    assert.include(history, "--filter=tree:0 --unshallow --tags -- origin refs/heads/main");
  });

  it("holds every git that reaches the remote, submodules' included, to HTTPS without redirects or hooks", () => {
    const ran = run({ git: FAKE_GIT }, { token: true });
    assert.strictEqual(ran.status, 0, ran.stderr);
    const remote = ran.calls
      .split("\n")
      .filter((line) => / (?:ls-remote|fetch|checkout|submodule) /u.test(line));
    assert.lengthOf(remote, 5);
    for (const call of remote) {
      assert.include(call, "-c protocol.allow=never -c protocol.https.allow=always");
      assert.include(call, "-c http.followRedirects=false");
      assert.include(call, "-c http.lowSpeedLimit=1024 -c http.lowSpeedTime=60");
      assert.include(call, "-c core.hooksPath=/dev/null");
      assert.include(call, "-c credential.https://github.com/acme.helper=!f()");
      assert.include(call, "-c credential.helper= ");
      assert.notInclude(call, TOKEN, "the token stays in the environment");
    }
  });

  it.each([
    [
      "a context that is no directory of the commit",
      { context: "app", tree: "symlinked-context" },
      "There is no directory app at",
    ],
    [
      "a Dockerfile that is a symlink",
      { tree: "symlinked-dockerfile" },
      "There is no Dockerfile at",
    ],
  ] as const)("refuses %s before checking anything out", (_, options, said) => {
    const ran = run({ git: FAKE_GIT }, options);
    assert.notStrictEqual(ran.status, 0);
    assert.include(ran.stderr, said);
    assert.notInclude(ran.calls, " checkout ");
    assert.notInclude(ran.calls, "--no-write-fetch-head");
  });

  it("gives up on a remote that does not answer its listing in time", () => {
    const ran = run({ git: FAKE_GIT, timeout: SILENT_TIMEOUT });
    assert.notStrictEqual(ran.status, 0);
    assert.include(ran.stderr, "https://github.com/acme/app did not answer within 30 s.");
    assert.include(ran.calls, "timeout --kill-after=5 30 git ");
    assert.notInclude(ran.calls, " fetch ");
  });
});
