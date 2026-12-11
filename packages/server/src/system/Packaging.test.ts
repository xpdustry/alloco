import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodeURL from "node:url";

import { afterAll, assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

const REPO = NodeURL.fileURLToPath(new URL("../../../../", import.meta.url));
const INSTALLER = `${REPO}install/install.sh`;
const STAMP = `${REPO}install/stamp.sh`;
const MANIFEST_URL = "https://example.com/release/manifest.json";
const read = (path: string) => NodeFS.readFileSync(`${REPO}${path}`, "utf8");

const scratch = NodeFS.mkdtempSync(`${NodeOS.tmpdir()}/alloco-shim-`);
afterAll(() => NodeFS.rmSync(scratch, { recursive: true, force: true }));
let runs = 0;

/**
 * `docker`, `curl` and `id` stand-ins: each says what it was asked in `calls`, `docker run` keeps
 * its arguments one a line in `run` and answers as `alloco install` would, `curl` downloads
 * `$MANIFEST_BODY`.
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
  installer: string = INSTALLER,
): Shim => {
  const { dir, rooted, env: runEnv } = prepareRun(args, env, prepare, hidden);
  const result = NodeChildProcess.spawnSync("bash", [installer, ...rooted], {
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

/** What `docker run` hands `alloco install` past the host prefix, socket and root. */
const installArgs = (run: ReadonlyArray<string>) => {
  const args = run.slice(run.indexOf("install") + 1);
  assert.deepStrictEqual(args.slice(0, 3), ["--host-prefix", "/host", "--docker-socket"]);
  const rest = args.slice(4);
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
    assert.isAtMost(read("install/install.sh").split("\n").length, 100);
  });

  it("helps without Docker or root", () => {
    const help = shim(["--help"], { UID_STUB: "1000", PATH: "/usr/bin:/bin" });
    assert.strictEqual(help.status, 0, help.stderr);
    assert.include(help.stdout, "Usage: install.sh");
    assert.include(help.stdout, "alloco install --help");
    assert.deepStrictEqual(help.calls, []);
  });

  /** `install/stamp.sh` run as the release workflow runs it: the stamped copy, or its refusal. */
  const stamped = (manifest: string, image: string) => {
    runs += 1;
    const dir = `${scratch}/stamp-${runs}`;
    NodeFS.mkdirSync(dir);
    NodeFS.writeFileSync(`${dir}/manifest.json`, manifest);
    const result = NodeChildProcess.spawnSync("bash", [STAMP, `${dir}/manifest.json`, image], {
      encoding: "utf8",
    });
    NodeFS.writeFileSync(`${dir}/install.sh`, result.stdout);
    return { ...result, installer: `${dir}/install.sh` };
  };

  it("installs its own release once stamped, reading no JSON and downloading nothing", () => {
    const image = `registry.example/alloco@sha256:${"a".repeat(64)}`;
    const release = stamped(PRETTY, image);
    assert.strictEqual(release.status, 0, release.stderr);
    const parsed = NodeChildProcess.spawnSync("bash", ["-n", release.installer]);
    assert.strictEqual(parsed.status, 0);
    const host = ["jq", "python3", "node", "curl"];
    const result = shim(
      ["--node-addresses", "203.0.113.7"],
      {},
      undefined,
      host,
      release.installer,
    );
    assert.strictEqual(result.status, 0, result.stderr);
    assert.strictEqual(result.stdout, '{"name":"alloco"}\n');
    assert.isFalse(result.calls.some((call) => call.startsWith("curl")));
    assert.include(result.calls, `docker image inspect ${image}`);
    assert.strictEqual(result.run[result.run.indexOf("install") - 2], image);
    const bound = bindsOf(result.run)
      .find((bind) => bind.endsWith(":/manifest.json:ro"))
      ?.split(":")[0];
    assert.isDefined(bound);
    // The stamped manifest is what `alloco install` reads, and goes once it is done with it.
    assert.isFalse(NodeFS.existsSync(bound ?? ""));
    assert.deepStrictEqual(installArgs(result.run), [
      "--manifest",
      "/manifest.json",
      "--node-addresses",
      "203.0.113.7",
    ]);

    // --image still wins, and then nothing of the release goes in.
    const other = shim(
      ["--image", "registry.example/alloco:dev"],
      {},
      undefined,
      host,
      release.installer,
    );
    assert.strictEqual(other.status, 0, other.stderr);
    assert.include(other.run, "registry.example/alloco:dev");
    assert.notInclude(other.run, "--manifest");
  });

  it("stamps only a manifest and image it can hold in single quotes, naming each other", () => {
    const image = `registry.example/alloco@sha256:${"a".repeat(64)}`;
    for (const [manifest, refused] of [
      [PRETTY.replace("0.1.0", "it's"), "single quote"],
      [PRETTY.replace("0.1.0", "0.1.0\u001b"), "control character"],
      ["", "is empty"],
      [PRETTY, "not an image reference its manifest names"],
    ] as const) {
      const wanted = manifest === PRETTY ? "registry.example/other:1" : image;
      const result = stamped(manifest, wanted);
      assert.strictEqual(result.status, 1, manifest);
      assert.include(result.stderr, refused, manifest);
    }
    const release = read(".github/workflows/release.yaml");
    assert.include(release, 'install/stamp.sh manifest.json "$ALLOCO" > release/install.sh');
    assert.include(release, "manifest.json release/install.sh");
    assert.notInclude(release, "install/install.sh");
  });

  it("needs --image as the repository has it, and --image beside a manifest", () => {
    const bare = shim(["--node-addresses", "203.0.113.7"]);
    assert.strictEqual(bare.status, 1);
    assert.include(bare.stderr, "this install.sh is not a release's: pass --image IMAGE");
    const manifestOnly = shim(["--manifest", "m.json"], {}, (dir) =>
      NodeFS.writeFileSync(`${dir}/m.json`, PRETTY),
    );
    assert.strictEqual(manifestOnly.status, 1);
    assert.include(manifestOnly.stderr, "--manifest needs --image too");
    for (const refused of [bare, manifestOnly]) assert.deepStrictEqual(refused.calls, []);
  });

  it("binds a local or downloaded manifest beside --image, read-only", () => {
    const local = shim(
      [
        "--image",
        "registry.example/alloco:dev",
        "--manifest",
        "release/manifest.json",
        "--dry-run",
      ],
      {},
      (dir) => {
        NodeFS.mkdirSync(`${dir}/release`);
        NodeFS.writeFileSync(`${dir}/release/manifest.json`, PRETTY);
      },
    );
    assert.strictEqual(local.status, 0, local.stderr);
    assert.isFalse(local.calls.some((call) => call.startsWith("curl")));
    assert.include(bindsOf(local.run), `${local.dir}/release/manifest.json:/manifest.json:ro`);
    assert.deepStrictEqual(installArgs(local.run), [
      "--dry-run",
      "--manifest",
      "/manifest.json",
      "--image",
      "registry.example/alloco:dev",
    ]);

    const downloaded = shim(["--image", "x:1", "--manifest", MANIFEST_URL], {
      MANIFEST_BODY: PRETTY,
    });
    assert.strictEqual(downloaded.status, 0, downloaded.stderr);
    const download = bindsOf(downloaded.run)
      .find((bind) => bind.endsWith(":/manifest.json:ro"))
      ?.split(":")[0];
    assert.include(downloaded.calls, `curl -fsSL ${MANIFEST_URL} -o ${download}`);
    assert.isFalse(NodeFS.existsSync(download ?? ""));

    const imageOnly = shim(["--image", "registry.example/alloco:dev"]);
    assert.strictEqual(imageOnly.status, 0, imageOnly.stderr);
    assert.isFalse(imageOnly.calls.some((call) => call.startsWith("curl")));
    assert.notInclude(imageOnly.run, "--manifest");
  });

  it("refuses an empty value rather than falling back to a default", () => {
    for (const flag of ["--image", "--manifest", "--root", "--log-dir"]) {
      const empty = shim([flag, "", "--node-addresses", "203.0.113.7"]);
      assert.strictEqual(empty.status, 1, flag);
      assert.include(empty.stderr, `${flag} takes a value`);
      assert.deepStrictEqual(empty.calls, [], flag);
    }
  });

  it("refuses a manifest it cannot read or download, and an image no reference can be", () => {
    const missing = shim(["--image", "x:1", "--manifest", "nowhere.json"]);
    assert.strictEqual(missing.status, 1);
    assert.include(missing.stderr, "cannot read the manifest");
    const offline = shim(["--image", "x:1", "--manifest", MANIFEST_URL], {}, (dir) => {
      NodeFS.unlinkSync(`${dir}/bin/curl`);
      NodeFS.writeFileSync(`${dir}/bin/curl`, "#!/bin/bash\nexit 22\n", { mode: 0o755 });
    });
    assert.strictEqual(offline.status, 1);
    assert.include(offline.stderr, `cannot download ${MANIFEST_URL}`);
    const flag = shim(["--image", "--privileged"]);
    assert.strictEqual(flag.status, 1);
    assert.include(flag.stderr, "not an image reference");
    for (const refused of [missing, offline, flag]) assert.deepStrictEqual(refused.run, []);
  });

  it.effect("reads --flag=value as --flag value, and takes --dry-run only alone", () =>
    Effect.gen(function* () {
      const root = `${scratch}/eq-root`;
      const dry = shim([`--root=${root}`, "--image=registry.example/alloco:2", "--dry-run"]);
      assert.strictEqual(dry.status, 0, dry.stderr);
      assert.isFalse(NodeFS.existsSync(root));
      assert.isTrue(bindsOf(dry.run).every((bind) => bind.endsWith(":ro")));
      assert.strictEqual(dry.run[dry.run.indexOf("install") - 2], "registry.example/alloco:2");
      assert.deepStrictEqual(dry.run.slice(dry.run.indexOf("install") + 5), [
        "--dry-run",
        "--root",
        root,
        "--image",
        "registry.example/alloco:2",
      ]);

      const manifest = shim(["--image=x", "--manifest=m.json", "--dry-run"], {}, (dir) =>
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

    const real = shim(["--image", "x", "--root", root]);
    assert.strictEqual(real.status, 0, real.stderr);
    // Traversable, not listable: a log shipper reaches the gateway's logs and nothing else.
    assert.strictEqual(NodeFS.statSync(root).mode & 0o777, 0o711);
    const binds = bindsOf(real.run);
    assert.includeMembers(binds, [
      `${root}:/host${root}:rw`,
      "/sys/fs/cgroup:/host/sys/fs/cgroup:ro",
    ]);
    // Everything alloco keeps is under the root: no /run, /var/log or /etc/tmpfiles.d.
    for (const dir of ["/run", "/var/log", "/etc/tmpfiles.d"]) {
      assert.isFalse(
        binds.some((bind) => bind.startsWith(`${dir}:`)),
        dir,
      );
    }
    for (const bind of binds) {
      const [source, target] = bind.split(":");
      assert.notStrictEqual(source, "/", bind);
      assert.isTrue(target === "/manifest.json" || target?.startsWith("/host/") === true, bind);
    }
    assert.includeMembers(
      [...real.run],
      [
        "--rm",
        "--log-driver",
        "none",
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

  it("makes and binds a --log-dir outside the root, refusing one it cannot bind", () => {
    const logs = `${scratch}/logs/alloco`;
    const dry = shim(["--image", "x", "--log-dir", logs, "--dry-run"]);
    assert.strictEqual(dry.status, 0, dry.stderr);
    assert.isFalse(NodeFS.existsSync(logs));
    assert.deepStrictEqual(installArgs(dry.run), ["--dry-run", "--image", "x", "--log-dir", logs]);

    const real = shim(["--image", "x", `--log-dir=${logs}`]);
    assert.strictEqual(real.status, 0, real.stderr);
    assert.strictEqual(NodeFS.statSync(logs).mode & 0o777, 0o755);
    assert.include(bindsOf(real.run), `${logs}:/host${logs}:rw`);
    assert.deepStrictEqual(installArgs(real.run), ["--image", "x", "--log-dir", logs]);

    const refused = shim(["--image", "x", "--log-dir", "/var/log/a:b"]);
    assert.strictEqual(refused.status, 1);
    assert.include(refused.stderr, "--log-dir must be an absolute path");
    assert.deepStrictEqual(refused.run, []);

    // In, at or above the root: refused before anything is made, the root included.
    const root = `${scratch}/fresh/alloco`;
    for (const dir of [`${root}/data/logs`, root, `${scratch}/fresh`]) {
      const inside = shim(["--image", "x", "--root", root, "--log-dir", dir]);
      assert.strictEqual(inside.status, 1, dir);
      assert.include(inside.stderr, `--log-dir must be outside --root: ${dir}`);
      assert.deepStrictEqual(inside.run, [], dir);
      assert.isFalse(NodeFS.existsSync(root), dir);
    }
    const beside = shim(["--image", "x", "--root", root, "--log-dir", `${root}-logs`]);
    assert.strictEqual(beside.status, 0, beside.stderr);
  });

  it("ends as alloco install does", () => {
    const failed = shim(["--image", "x"], { RUN_EXIT: "2" });
    assert.strictEqual(failed.status, 2);
  });
});
