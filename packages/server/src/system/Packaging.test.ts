import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";

import { afterAll, assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

const REPO = new URL("../../../../", import.meta.url).pathname;
const INSTALLER = `${REPO}install/install.sh`;
const DEFAULT_MANIFEST =
  "https://github.com/xpdustry/alloco/releases/latest/download/manifest.json";
const read = (path: string) => NodeFS.readFileSync(`${REPO}${path}`, "utf8");

const scratch = NodeFS.mkdtempSync(`${NodeOS.tmpdir()}/alloco-shim-`);
afterAll(() => NodeFS.rmSync(scratch, { recursive: true, force: true }));
let runs = 0;

/**
 * `docker`, `curl`, `id` and `containerd` stand-ins: each says what it was asked in `calls`,
 * `docker run` keeps its arguments one a line in `run` and answers as `alloco install` would,
 * `curl` downloads `$MANIFEST_BODY`, `containerd` has its root at `$CONTAINERD_ROOT` (or prints
 * `$CONTAINERD_LINE` as its top-level root line).
 */
const STUBS = {
  docker: `#!/bin/bash
printf 'docker %s\\n' "$*" >>"$STUB/calls"
case $1 in
  info) exit "\${DOCKER_DOWN:-0}" ;;
  image) exit "\${IMAGE_MISSING:-0}" ;;
  run) printf '%s\\n' "$@" >"$STUB/run" && printf '{"name":"alloco"}\\n' && exit "\${RUN_EXIT:-0}" ;;
esac`,
  curl: `#!/bin/bash
printf 'curl %s\\n' "$*" >>"$STUB/calls"
while [[ $# -gt 0 ]]; do [[ $1 == -o ]] && printf '%s' "$MANIFEST_BODY" >"$2"; shift; done`,
  id: `#!/bin/bash
printf '%s\\n' "\${UID_STUB:-0}"`,
  containerd: `#!/bin/bash
printf 'containerd %s\\n' "$*" >>"$STUB/calls"
q=\${CONTAINERD_QUOTE:-'"'}
line=\${CONTAINERD_LINE-"root = $q\${CONTAINERD_ROOT:-/var/lib/containerd}$q"}
printf 'version = 2\\n%s\\nstate = "/run/containerd"\\n\\n[plugins]\\nroot = "/nested"\\n' "$line"`,
};

/** Shared default stub executables, written once for runs that do not override a stub. */
const defaultStubs = `${scratch}/stubs`;
NodeFS.mkdirSync(defaultStubs);
for (const [name, body] of Object.entries(STUBS)) {
  NodeFS.writeFileSync(`${defaultStubs}/${name}`, body, { mode: 0o755 });
}

/** Each host directory made so far, by the programs it hides: runs only read them. */
const hosts = new Map<string, string>();

/** The programs a host has, but for `hidden`: `/usr/bin` and `/bin`, and node where it runs from. */
const hostWithout = (bin: string, hidden: ReadonlyArray<string>) => {
  const key = hidden.toSorted().join(",");
  let host = hosts.get(key);
  if (host === undefined) {
    host = `${scratch}/host-${hosts.size}`;
    NodeFS.mkdirSync(host);
    const programs = new Map([["node", process.execPath]]);
    for (const from of ["/bin", "/usr/bin"]) {
      for (const name of NodeFS.readdirSync(from)) programs.set(name, `${from}/${name}`);
    }
    for (const [name, path] of programs) {
      if (!hidden.includes(name)) NodeFS.symlinkSync(path, `${host}/${name}`);
    }
    hosts.set(key, host);
  }
  return `${bin}:${host}`;
};

interface Shim {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
  /** Every stub call, in order. */
  readonly calls: ReadonlyArray<string>;
  /** `docker run`'s arguments, `[]` when it never ran. */
  readonly run: ReadonlyArray<string>;
  /** The directory the stubs worked in, which `install.sh` may write to as `cwd`. */
  readonly dir: string;
}

const prepareRun = (
  args: ReadonlyArray<string>,
  env: Record<string, string>,
  prepare: ((dir: string) => void) | undefined,
  hidden: ReadonlyArray<string> | undefined,
) => {
  runs += 1;
  const dir = `${scratch}/run-${runs}`;
  let bin = defaultStubs;
  if (prepare !== undefined) {
    bin = `${dir}/bin`;
    NodeFS.mkdirSync(bin, { recursive: true });
    for (const name of Object.keys(STUBS)) {
      NodeFS.symlinkSync(`${defaultStubs}/${name}`, `${bin}/${name}`);
    }
    prepare(dir);
  } else {
    NodeFS.mkdirSync(dir);
  }
  const given = args.some((arg) => arg === "--root" || arg.startsWith("--root="));
  const rooted = given ? args : ["--root", `${dir}/root`, ...args];
  const path = hidden === undefined ? `${bin}:/usr/bin:/bin` : hostWithout(bin, hidden);
  return { dir, rooted, env: { PATH: path, STUB: dir, ...env } };
};

const finishRun = (dir: string, status: number | null, stdout: string, stderr: string): Shim => {
  const lines = (file: string) =>
    NodeFS.existsSync(`${dir}/${file}`)
      ? NodeFS.readFileSync(`${dir}/${file}`, "utf8").trimEnd().split("\n")
      : [];
  return { status, stdout, stderr, calls: lines("calls"), run: lines("run"), dir };
};

/**
 * One `install.sh` run on stubs, as root unless `UID_STUB` says otherwise, its root in its own
 * directory unless `--root` names one, on a host without the `hidden` programs.
 */
const shim = (
  args: ReadonlyArray<string>,
  env: Record<string, string> = {},
  prepare?: (dir: string) => void,
  hidden?: ReadonlyArray<string>,
): Shim => {
  const { dir, rooted, env: runEnv } = prepareRun(args, env, prepare, hidden);
  const result = NodeChildProcess.spawnSync("bash", [INSTALLER, ...rooted], {
    encoding: "utf8",
    cwd: dir,
    env: runEnv,
    timeout: 20_000,
  });
  return finishRun(dir, result.status, result.stdout, result.stderr);
};

const shimEffect = (
  args: ReadonlyArray<string>,
  env: Record<string, string> = {},
  prepare?: (dir: string) => void,
  hidden?: ReadonlyArray<string>,
): Effect.Effect<Shim> =>
  Effect.callback((resume) => {
    const { dir, rooted, env: runEnv } = prepareRun(args, env, prepare, hidden);
    const child = NodeChildProcess.execFile(
      "bash",
      [INSTALLER, ...rooted],
      { encoding: "utf8", cwd: dir, env: runEnv, timeout: 20_000 },
      (error, stdout, stderr) => {
        const status = error === null ? 0 : typeof error.code === "number" ? error.code : null;
        resume(Effect.succeed(finishRun(dir, status, stdout, stderr)));
      },
    );
    return Effect.sync(() => {
      child.kill();
    });
  });

const SHIM_CONCURRENCY = 8;

/** The `-v` binds of a `docker run`, source to target and options. */
const bindsOf = (run: ReadonlyArray<string>) =>
  run.flatMap((arg, index) => (run[index - 1] === "-v" ? [arg] : []));

/** The containerd root `docker run` hands `alloco install`. */
const containerdRootOf = (run: ReadonlyArray<string>) => {
  const args = run.slice(run.indexOf("install") + 1);
  assert.deepStrictEqual(args.slice(0, 3), ["--host-prefix", "/host", "--docker-socket"]);
  assert.strictEqual(args[4], "--containerd-root");
  return args[5];
};

/** What `docker run` hands `alloco install` past the host prefix, socket, containerd and root. */
const installArgs = (run: ReadonlyArray<string>) => {
  containerdRootOf(run);
  const rest = run.slice(run.indexOf("install") + 7);
  const root = rest.indexOf("--root");
  const ended = rest.indexOf("--");
  return root < 0 || (ended >= 0 && ended < root) ? rest : rest.toSpliced(root, 2);
};

const PRETTY = `{
  "version": "0.1.0",
  "images": {
    "alloco": "registry.example/alloco@sha256:${"a".repeat(64)}",
    "gateway": "registry.example/gateway@sha256:${"b".repeat(64)}",
    "builder": "moby/buildkit@sha256:${"c".repeat(64)}"
  }
}
`;

describe("install.sh", () => {
  it("parses, and passes ShellCheck's reading of it as bash", () => {
    const parsed = NodeChildProcess.spawnSync("bash", ["-n", INSTALLER], { encoding: "utf8" });
    assert.strictEqual(parsed.status, 0, parsed.stderr);
    assert.isAtMost(read("install/install.sh").split("\n").length, 110);
  });

  it("helps without Docker or root", () => {
    const help = shim(["--help"], { UID_STUB: "1000", PATH: "/usr/bin:/bin" });
    assert.strictEqual(help.status, 0, help.stderr);
    assert.include(help.stdout, "Usage: install.sh");
    assert.include(help.stdout, "alloco install --help");
    assert.deepStrictEqual(help.calls, []);
  });

  it("installs the latest release by default, its manifest downloaded and bound read-only", () => {
    const result = shim(["--node-addresses", "203.0.113.7"], { MANIFEST_BODY: PRETTY });
    assert.strictEqual(result.status, 0, result.stderr);
    assert.strictEqual(result.stdout, '{"name":"alloco"}\n');
    const image = `registry.example/alloco@sha256:${"a".repeat(64)}`;
    const download = bindsOf(result.run)
      .find((bind) => bind.endsWith(":/manifest.json:ro"))
      ?.split(":")[0];
    assert.isDefined(download);
    assert.include(result.calls, `curl -fsSL ${DEFAULT_MANIFEST} -o ${download}`);
    assert.include(result.calls, `docker image inspect ${image}`);
    // The download goes once the installer is done with it.
    assert.isFalse(NodeFS.existsSync(download ?? ""));
    assert.strictEqual(result.run[result.run.indexOf("install") - 2], image);
    assert.deepStrictEqual(installArgs(result.run), [
      "--manifest",
      "/manifest.json",
      "--node-addresses",
      "203.0.113.7",
    ]);
  });

  it("reads a local manifest, compact or pretty, and lets --image win over it", () => {
    const compact = `{"version":"0.1.0","images":{"gateway":"g:1","alloco":"registry.example/alloco:0.1.0"}}`;
    const local = shim(["--manifest", "release/manifest.json", "--dry-run"], {}, (dir) => {
      NodeFS.mkdirSync(`${dir}/release`);
      NodeFS.writeFileSync(`${dir}/release/manifest.json`, compact);
    });
    assert.strictEqual(local.status, 0, local.stderr);
    assert.isFalse(local.calls.some((call) => call.startsWith("curl")));
    assert.include(bindsOf(local.run), `${local.dir}/release/manifest.json:/manifest.json:ro`);
    assert.include(local.run, "registry.example/alloco:0.1.0");
    assert.deepStrictEqual(installArgs(local.run), ["--dry-run", "--manifest", "/manifest.json"]);

    const pinned = shim(
      ["--image", "registry.example/alloco:dev", "--manifest", "m.json"],
      {},
      (dir) => NodeFS.writeFileSync(`${dir}/m.json`, PRETTY),
    );
    assert.strictEqual(pinned.status, 0, pinned.stderr);
    assert.include(pinned.run, "registry.example/alloco:dev");
    assert.deepStrictEqual(installArgs(pinned.run), [
      "--manifest",
      "/manifest.json",
      "--image",
      "registry.example/alloco:dev",
    ]);

    const imageOnly = shim(["--image", "registry.example/alloco:dev"]);
    assert.strictEqual(imageOnly.status, 0, imageOnly.stderr);
    assert.isFalse(imageOnly.calls.some((call) => call.startsWith("curl")));
    assert.notInclude(imageOnly.run, "--manifest");
  });

  it("refuses an empty value rather than falling back to the latest release", () => {
    for (const flag of ["--image", "--manifest", "--root", "--containerd-root"]) {
      const empty = shim([flag, "", "--node-addresses", "203.0.113.7"], { MANIFEST_BODY: PRETTY });
      assert.strictEqual(empty.status, 1, flag);
      assert.include(empty.stderr, `${flag} takes a value`);
      assert.deepStrictEqual(empty.calls, [], flag);
    }
  });

  it("refuses a manifest it cannot read or that names no alloco image", () => {
    const missing = shim(["--manifest", "nowhere.json"]);
    assert.strictEqual(missing.status, 1);
    assert.include(missing.stderr, "cannot read the manifest");
    const nameless = shim(["--manifest", "m.json"], {}, (dir) =>
      NodeFS.writeFileSync(`${dir}/m.json`, '{"version": "0.1.0", "images": {"gateway": "g:1"}}'),
    );
    assert.strictEqual(nameless.status, 1);
    assert.include(nameless.stderr, "no image reference in");
    assert.include(nameless.stderr, "m.json's images.alloco");
    const offline = shim([], { MANIFEST_BODY: "" }, (dir) => {
      NodeFS.unlinkSync(`${dir}/bin/curl`);
      NodeFS.writeFileSync(`${dir}/bin/curl`, "#!/bin/bash\nexit 22\n", { mode: 0o755 });
    });
    assert.strictEqual(offline.status, 1);
    assert.include(offline.stderr, `cannot download ${DEFAULT_MANIFEST}`);
    for (const refused of [missing, nameless, offline]) assert.deepStrictEqual(refused.run, []);
  });

  for (const reader of ["jq", "python3", "node"] as const) {
    const others = ["jq", "python3", "node"].filter((name) => name !== reader);
    const usable = reader === "node" || NodeFS.existsSync(`/usr/bin/${reader}`);
    it.effect.skipIf(!usable)(
      `reads exactly images.alloco with ${reader}, refusing it unusable`,
      () =>
        Effect.gen(function* () {
          const readManifest = (manifest: string) =>
            shimEffect(
              ["--manifest", "m.json"],
              {},
              (dir) => NodeFS.writeFileSync(`${dir}/m.json`, manifest),
              [...others, "containerd"],
            );
          const valid = [
            '{"metadata": {"alloco": "evil.example/x:1"}, "images": {"alloco": "good.example/x:1"}}',
            '{"images": {"gateway": "g:1", "alloco"\n  :\n  "good.example/x:1"}}',
          ];
          const invalid = [
            '{"images": {}}',
            '{"alloco": "evil.example/x:1", "images": {"gateway": "g:1"}}',
            '{"images": {"alloco": 1}}',
            '{"images": {"alloco": ["x"]}}',
            '{"images": "x"}',
            '["x"]',
            '{"images": {"alloco": ""}}',
            '{"images": {"alloco": "good.example/x:1 --privileged"}}',
            '{"images": {"alloco": "good.example/x:1\\n"}}',
            '{"images": {"alloco": "good.example/x:1\\t"}}',
            '{"images": {"alloco": "--privileged"}}',
            // Bash would drop a NUL from what the reader prints: the reader refuses it first.
            '{"images": {"alloco": "good.example/x:1\\u0000"}}',
            '{"images": {"alloco": "good.example/x:1\\u0000--privileged"}}',
            '{"images": {"alloco": "\\u0000-x:1"}}',
            '{"images": {"alloco": "good.example/x:1\\u007f"}}',
            '{"images": {"alloco": "good.example/x:1\\u001b"}}',
            '{"images": {"alloco": "good.example/x:1\\r"}}',
            '{"images": {"alloco": "a:1"}} {"images": {"alloco": "b:1"}}',
            "{not json",
          ];
          const [validResults, invalidResults] = yield* Effect.all(
            [
              Effect.forEach(
                valid,
                (manifest) => Effect.map(readManifest(manifest), (res) => [manifest, res] as const),
                { concurrency: SHIM_CONCURRENCY },
              ),
              Effect.forEach(
                invalid,
                (manifest) => Effect.map(readManifest(manifest), (res) => [manifest, res] as const),
                { concurrency: SHIM_CONCURRENCY },
              ),
            ],
            { concurrency: 2 },
          );
          for (const [manifest, found] of validResults) {
            assert.strictEqual(found.status, 0, found.stderr);
            assert.include(found.calls, "docker image inspect good.example/x:1", manifest);
            assert.strictEqual(found.run[found.run.indexOf("install") - 2], "good.example/x:1");
          }
          for (const [manifest, refused] of invalidResults) {
            assert.strictEqual(refused.status, 1, manifest);
            assert.include(refused.stderr, "no image reference in", manifest);
            assert.isFalse(
              refused.calls.some(
                (call) => call.startsWith("docker image") || call.startsWith("docker pull"),
              ),
              manifest,
            );
            assert.deepStrictEqual(refused.run, [], manifest);
          }
        }),
    );
  }

  it("asks for a JSON reader, or --image, when the host has none", () => {
    const write = (dir: string) => NodeFS.writeFileSync(`${dir}/m.json`, PRETTY);
    const bare = shim(["--manifest", "m.json"], {}, write, ["jq", "python3", "node"]);
    assert.strictEqual(bare.status, 1);
    assert.include(bare.stderr, "needs jq, python3 or node: install one, or pass --image");
    assert.deepStrictEqual(bare.run, []);
    const given = shim(["--manifest", "m.json", "--image", "x:1"], {}, write, [
      "jq",
      "python3",
      "node",
    ]);
    assert.strictEqual(given.status, 0, given.stderr);
  });

  it.effect("reads --flag=value as --flag value, and takes --dry-run only alone", () =>
    Effect.gen(function* () {
      const root = `${scratch}/eq-root`;
      const dry = shim([`--root=${root}`, "--image=registry.example/alloco:2", "--dry-run"]);
      assert.strictEqual(dry.status, 0, dry.stderr);
      assert.isFalse(NodeFS.existsSync(root));
      assert.isTrue(bindsOf(dry.run).every((bind) => bind.endsWith(":ro")));
      assert.strictEqual(dry.run[dry.run.indexOf("install") - 2], "registry.example/alloco:2");
      assert.deepStrictEqual(dry.run.slice(dry.run.indexOf("install") + 7), [
        "--dry-run",
        "--root",
        root,
        "--image",
        "registry.example/alloco:2",
      ]);

      const manifest = shim(["--manifest=m.json", "--dry-run"], {}, (dir) =>
        NodeFS.writeFileSync(`${dir}/m.json`, PRETTY),
      );
      assert.strictEqual(manifest.status, 0, manifest.stderr);
      assert.include(bindsOf(manifest.run), `${manifest.dir}/m.json:/manifest.json:ro`);

      // No second reading of Effect's boolean words: any value is refused before anything runs.
      const valued = [
        ["--dry-run=true"],
        ["--dry-run=false"],
        ["--dry-run=maybe"],
        ["--no-dry-run"],
        ["--dry-run", "false"],
        ["--dry-run", "yes"],
      ] as const;
      const refusedResults = yield* Effect.forEach(
        valued,
        (args) => Effect.map(shimEffect(["--image", "x", ...args]), (res) => [args, res] as const),
        { concurrency: SHIM_CONCURRENCY },
      );
      for (const [args, refused] of refusedResults) {
        assert.strictEqual(refused.status, 1, args.join(" "));
        assert.include(refused.stderr, "pass --dry-run alone, without a value", args.join(" "));
        assert.deepStrictEqual(refused.calls, [], args.join(" "));
      }

      // Past `--`, nothing is the shim's: alloco install reads it as given, the shim's own first.
      const ended = shim(["--image", "x", "--", "--dry-run"]);
      assert.strictEqual(ended.status, 0, ended.stderr);
      assert.deepStrictEqual(installArgs(ended.run), ["--image", "x", "--", "--dry-run"]);
      assert.isFalse(bindsOf(ended.run).every((bind) => bind.endsWith(":ro")));
      const before = shim(
        ["--image", "x", "--dry-run", "--manifest", "m.json", "--", "extra"],
        {},
        (dir) => NodeFS.writeFileSync(`${dir}/m.json`, PRETTY),
      );
      assert.strictEqual(before.status, 0, before.stderr);
      assert.deepStrictEqual(installArgs(before.run), [
        "--dry-run",
        "--manifest",
        "/manifest.json",
        "--image",
        "x",
        "--",
        "extra",
      ]);
    }),
  );

  it("finds containerd's root and binds it for the disk checks, refusing one it cannot bind", () => {
    const standard = shim(["--image", "x"]);
    assert.include(standard.calls, "containerd config dump");
    assert.strictEqual(containerdRootOf(standard.run), "/var/lib/containerd");

    const custom = `${scratch}/containerd root`;
    NodeFS.mkdirSync(custom, { recursive: true });
    const found = shim(["--image", "x"], { CONTAINERD_ROOT: custom, CONTAINERD_QUOTE: "'" });
    assert.strictEqual(found.status, 0, found.stderr);
    assert.strictEqual(containerdRootOf(found.run), custom);
    assert.include(bindsOf(found.run), `${custom}:/host${custom}:ro`);
    // Each string by its own delimiter: the other quote is a character in it.
    const quoted = shim(["--image", "x"], { CONTAINERD_LINE: `root = "/mnt/it's-containerd"` });
    assert.strictEqual(quoted.status, 0, quoted.stderr);
    assert.strictEqual(containerdRootOf(quoted.run), "/mnt/it's-containerd");
    // A root it cannot read is never taken for the default.
    const unread = shim(["--image", "x"], { CONTAINERD_LINE: 'root = "/mnt/a" # comment' });
    assert.strictEqual(unread.status, 1);
    assert.include(unread.stderr, "cannot read containerd's root from");
    assert.include(unread.stderr, "pass --containerd-root PATH");
    assert.deepStrictEqual(unread.run, []);
    const rootless = shim(["--image", "x"], { CONTAINERD_LINE: 'state = "/run/x"' });
    assert.strictEqual(rootless.status, 0, rootless.stderr);
    assert.strictEqual(containerdRootOf(rootless.run), "/var/lib/containerd");

    const given = shim(["--image", "x", `--containerd-root=${custom}`], {
      CONTAINERD_ROOT: "/x",
    });
    assert.strictEqual(containerdRootOf(given.run), custom);
    assert.isFalse(given.calls.some((call) => call.startsWith("containerd")));

    const none = shim(["--image", "x"], {}, undefined, ["containerd"]);
    assert.strictEqual(none.status, 0, none.stderr);
    assert.strictEqual(containerdRootOf(none.run), "/var/lib/containerd");

    const bad = shim(["--image", "x"], { CONTAINERD_ROOT: "/srv/../etc" });
    assert.strictEqual(bad.status, 1);
    assert.include(bad.stderr, "containerd's root must be an absolute path");
    assert.deepStrictEqual(bad.run, []);
  });

  it("pulls the image only when Docker does not have it", () => {
    const missing = shim(["--image", "registry.example/alloco:1"], { IMAGE_MISSING: "1" });
    assert.strictEqual(missing.status, 0, missing.stderr);
    assert.include(missing.calls, "docker pull registry.example/alloco:1");
    const present = shim(["--image", "registry.example/alloco:1"]);
    assert.isFalse(present.calls.some((call) => call.startsWith("docker pull")));
  });

  it("runs as root against a reachable Docker, unless only dry-running", () => {
    const user = shim(["--image", "x"], { UID_STUB: "1000" });
    assert.strictEqual(user.status, 1);
    assert.include(user.stderr, "run as root");
    assert.deepStrictEqual(user.calls, []);
    const dry = shim(["--image", "x", "--dry-run"], { UID_STUB: "1000" });
    assert.strictEqual(dry.status, 0, dry.stderr);
    const down = shim(["--image", "x"], { DOCKER_DOWN: "1" });
    assert.strictEqual(down.status, 1);
    assert.include(down.stderr, "Docker is not installed or its daemon is not reachable");
    assert.deepStrictEqual(down.run, []);
  });

  it("refuses a root it cannot bind, before making anything", () => {
    const refused = shim(["--image", "x", "--root", "/srv/../etc"]);
    assert.strictEqual(refused.status, 1);
    assert.include(refused.stderr, "--root must be an absolute path");
    assert.deepStrictEqual(refused.run, []);
  });

  it("binds host paths under /host, never /, read-only for a dry run, the root once made", () => {
    const root = `${scratch}/roots/node one`;
    const dry = shim(["--image", "x", "--root", root, "--dry-run"]);
    assert.strictEqual(dry.status, 0, dry.stderr);
    assert.isFalse(NodeFS.existsSync(root));
    const dryBinds = bindsOf(dry.run);
    assert.isTrue(
      dryBinds.every((bind) => bind.endsWith(":ro")),
      dryBinds.join(" "),
    );
    assert.isFalse(dryBinds.some((bind) => bind.startsWith(`${root}:`)));
    assert.include(dryBinds, "/run:/host/run:ro");

    const real = shim(["--image", "x", "--root", root]);
    assert.strictEqual(real.status, 0, real.stderr);
    assert.strictEqual(NodeFS.statSync(root).mode & 0o777, 0o700);
    const binds = bindsOf(real.run);
    assert.includeMembers(binds, [
      `${root}:/host${root}:rw`,
      "/run:/host/run:rw",
      "/var/log:/host/var/log:rw",
      "/sys/fs/cgroup:/host/sys/fs/cgroup:ro",
    ]);
    for (const bind of binds) {
      const [source, target] = bind.split(":");
      assert.notStrictEqual(source, "/", bind);
      assert.isTrue(target === "/manifest.json" || target?.startsWith("/host/") === true, bind);
    }
    assert.includeMembers(
      [...real.run],
      [
        "--rm",
        "--network",
        "host",
        "--userns",
        "host",
        "-e",
        "ALLOCO_ORIGINS",
        "-e",
        "ALLOCO_GATEWAY_IMAGE",
      ],
    );

    // An existing root keeps its mode: it may be shared.
    NodeFS.chmodSync(root, 0o755);
    const kept = shim(["--image", "x", "--root", root, "--dry-run"]);
    assert.include(bindsOf(kept.run), `${root}:/host${root}:ro`);
    assert.strictEqual(shim(["--image", "x", "--root", root]).status, 0);
    assert.strictEqual(NodeFS.statSync(root).mode & 0o777, 0o755);
  });

  it("ends as alloco install does", () => {
    const failed = shim(["--image", "x"], { RUN_EXIT: "2" });
    assert.strictEqual(failed.status, 2);
  });
});
