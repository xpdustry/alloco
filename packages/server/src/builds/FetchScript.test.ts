import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { Ids } from "@alloco/contract";
import { afterEach, assert, describe, it } from "@effect/vitest";

import * as FetchScript from "./FetchScript.ts";

const COMMIT = "c".repeat(40);

/**
 * `git` as far as the script drives it: options skipped, every call logged, and an archive of a
 * file and a script as `git archive` writes them, `0644` and `0755`.
 */
const FAKE_GIT = String.raw`#!/bin/sh
printf '%s\n' "$*" >> "$FAKE_LOG"
while [ "$1" = -c ]; do shift 2; done
case $1 in
  init) mkdir -p "$3/.git" ;;
  ls-remote) printf '%s\trefs/heads/main\n' "$FAKE_COMMIT" ;;
  fetch) printf '%s\t\tbranch main\n' "$FAKE_COMMIT" > .git/FETCH_HEAD ;;
  rev-parse) echo "$FAKE_COMMIT" ;;
  cat-file) exit 0 ;;
  archive)
    staged=$(mktemp -d)
    mkdir "$staged/bin"
    echo hello > "$staged/index.js"
    echo 'echo run' > "$staged/bin/run"
    chmod 0644 "$staged/index.js"
    chmod 0755 "$staged/bin" "$staged/bin/run"
    tar -cf "$4" -C "$staged" index.js bin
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
const run = (tools: Readonly<Record<string, string>>) => {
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
      context: ".",
      dockerfile: "Dockerfile",
    },
    "github.com:443:140.82.121.3",
    "alloco/alloco:test",
    "scratch",
    "builds",
    undefined,
    1024 ** 3,
  );
  const [script = ""] = request.command;
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(request.env ?? {})) {
    if (typeof value === "string") env[name] = value;
  }
  const log = NodePath.join(root, "calls");
  const ran = NodeChildProcess.spawnSync(
    "/bin/sh",
    ["-c", script.replaceAll("/work", work), "fetch"],
    {
      env: {
        ...env,
        PATH: `${bin}:/usr/local/bin:/usr/bin:/bin`,
        FAKE_LOG: log,
        FAKE_COMMIT: COMMIT,
      },
      encoding: "utf8",
    },
  );
  const calls = NodeFS.existsSync(log) ? NodeFS.readFileSync(log, "utf8") : "";
  return { ...ran, work, calls };
};

const modeOf = (path: string) => NodeFS.statSync(path).mode & 0o777;

describe("builds/FetchScript", () => {
  it("extracts the context readable by every user, while git's own files stay the builder's", () => {
    const ran = run({ git: FAKE_GIT });
    assert.strictEqual(ran.status, 0, ran.stderr);
    assert.include(ran.stdout, `${FetchScript.COMMIT_PREFIX}${COMMIT}`);
    const src = NodePath.join(ran.work, "src");
    assert.strictEqual(modeOf(src), 0o755);
    assert.strictEqual(modeOf(NodePath.join(src, "index.js")), 0o644);
    assert.strictEqual(modeOf(NodePath.join(src, "bin")), 0o755);
    assert.strictEqual(modeOf(NodePath.join(src, "bin", "run")), 0o755);
    assert.isFalse(NodeFS.existsSync(NodePath.join(ran.work, "git")));
    assert.isFalse(NodeFS.existsSync(NodePath.join(ran.work, "context.tar")));
  });

  it("connects only to the checked addresses and drops a remote that stalls", () => {
    const ran = run({ git: FAKE_GIT });
    assert.strictEqual(ran.status, 0, ran.stderr);
    const [listing, fetching] = ran.calls
      .split("\n")
      .filter((line) => / (?:ls-remote|fetch) /u.test(line));
    for (const call of [listing, fetching]) {
      assert.include(call, "-c http.curloptResolve=github.com:443:140.82.121.3");
      assert.include(call, "-c http.lowSpeedLimit=1024 -c http.lowSpeedTime=60");
      assert.include(call, "-c http.followRedirects=false");
    }
  });

  it("gives up on a remote that does not answer its listing in time", () => {
    const ran = run({ git: FAKE_GIT, timeout: SILENT_TIMEOUT });
    assert.notStrictEqual(ran.status, 0);
    assert.include(
      ran.stderr,
      `https://github.com/acme/app did not answer within ${FetchScript.ANSWER_SECONDS} s.`,
    );
    assert.include(ran.calls, `timeout --kill-after=5 ${FetchScript.ANSWER_SECONDS} git `);
    assert.notInclude(ran.calls, " fetch ");
  });
});
