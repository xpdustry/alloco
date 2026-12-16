import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodeProcess from "node:process";
import * as NodeURL from "node:url";

import { afterAll, assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

const REPO = NodeURL.fileURLToPath(new URL("../../../../", import.meta.url));
const INSTALLER = `${REPO}install/install.sh`;
const LATEST = "https://github.com/xpdustry/alloco/releases/latest/download/manifest.json";
const MANIFEST_URL = "https://example.com/release/manifest.json";

const scratch = NodeFS.mkdtempSync(`${NodeOS.tmpdir()}/alloco-shim-`);
afterAll(() => NodeFS.rmSync(scratch, { recursive: true, force: true }));
let runs = 0;

/**
 * `docker`, `curl` and `id` stand-ins: each says what it was asked in `calls`, `docker run` keeps
 * its arguments one a line in `run`, and `curl` serves the manifest or the requested CLI asset.
 */
const STUBS = {
  docker: `#!/usr/bin/env bash
printf 'docker %s\\n' "$*" >>"$STUB/calls"
case $1 in
  info) exit "\${DOCKER_DOWN:-0}" ;;
  image) exit "\${IMAGE_MISSING:-0}" ;;
  run) printf '%s\\n' "$@" >"$STUB/run" && printf '{"name":"alloco"}\\n' && exit "\${RUN_EXIT:-0}" ;;
esac`,
  curl: `#!/usr/bin/env bash
printf 'curl %s\\n' "$*" >>"$STUB/calls"
while [[ $# -gt 0 ]]; do
  case $1 in
    https://*) asset=\${1##*/} ;;
    -o) if [[ $asset == manifest.json ]]; then printf '%s' "$MANIFEST_BODY" >"$2"; else cp "$STUB/$asset" "$2"; fi; exit ;;
  esac
  shift
done`,
  uname: `#!/usr/bin/env bash
if [[ $1 == -s ]]; then echo Linux; else echo "\${ARCH:-x86_64}"; fi`,
  id: `#!/usr/bin/env bash
printf '%s\\n' "\${UID_STUB:-0}"`,
};

/** Shared default stub executables, written once for runs that do not override a stub. */
const defaultStubs = `${scratch}/stubs`;
NodeFS.mkdirSync(defaultStubs);
for (const [name, body] of Object.entries(STUBS)) {
  NodeFS.writeFileSync(`${defaultStubs}/${name}`, body, { mode: 0o755 });
}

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
  const rooted = given || args.includes("--cli") ? args : ["--root", `${dir}/root`, ...args];
  // oxlint-disable-next-line effecttsgo/process-env -- prefer our stubs, then the host’s shell tools
  const path = `${bin}:${NodeProcess.env["PATH"]}`;
  return { dir, rooted, env: { PATH: path, STUB: dir, HOME: dir, ...env } };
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
 * directory unless `--root` names one.
 */
const shim = (
  args: ReadonlyArray<string>,
  env: Record<string, string> = {},
  prepare?: (dir: string) => void,
): Shim => {
  const { dir, rooted, env: runEnv } = prepareRun(args, env, prepare);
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
): Effect.Effect<Shim> =>
  Effect.callback((resume) => {
    const { dir, rooted, env: runEnv } = prepareRun(args, env, prepare);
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
  it("parses as Bash", () => {
    const parsed = NodeChildProcess.spawnSync("bash", ["-n", INSTALLER], { encoding: "utf8" });
    assert.strictEqual(parsed.status, 0, parsed.stderr);
  });

  it("helps without Docker or root", () => {
    const help = shim(["--help"], { UID_STUB: "1000" });
    assert.strictEqual(help.status, 0, help.stderr);
    assert.include(help.stdout, "install.sh --cli");
    assert.include(help.stdout, "--server");
    assert.include(help.stdout, "alloco install --help");
    assert.deepStrictEqual(help.calls, []);
  });

  it("installs the matching verified CLI without root or Docker", () => {
    for (const [arch, target] of [
      ["x86_64", "x64"],
      ["aarch64", "arm64"],
    ] as const) {
      const asset = `alloco-linux-${target}`;
      const result = shim(["--cli"], { ARCH: arch, UID_STUB: "1000" }, (dir) => {
        NodeFS.writeFileSync(`${dir}/${asset}`, "#!/bin/sh\necho 'alloco v1.2.3'\n");
        const sum = NodeChildProcess.execFileSync("sha256sum", [asset], { cwd: dir });
        NodeFS.writeFileSync(`${dir}/${asset}.sha256`, sum);
      });
      assert.strictEqual(result.status, 0, result.stderr);
      assert.include(result.stdout, "alloco v1.2.3");
      assert.isTrue(result.calls.every((call) => call.startsWith("curl ")));
      const bin = `${result.dir}/.local/bin`;
      assert.deepStrictEqual(NodeFS.readdirSync(bin), ["alloco"]);
      NodeFS.accessSync(`${bin}/alloco`, NodeFS.constants.X_OK);
    }
  });

  it("keeps the previous CLI when verification fails", () => {
    const result = shim(["--cli"], {}, (dir) => {
      NodeFS.mkdirSync(`${dir}/.local/bin`, { recursive: true });
      NodeFS.writeFileSync(`${dir}/.local/bin/alloco`, "previous");
      NodeFS.writeFileSync(`${dir}/alloco-linux-x64`, "#!/bin/sh\nexit 0\n");
      NodeFS.writeFileSync(`${dir}/alloco-linux-x64.sha256`, "wrong");
    });
    assert.strictEqual(result.status, 1);
    assert.include(result.stderr, "SHA-256 mismatch");
    assert.strictEqual(NodeFS.readFileSync(`${result.dir}/.local/bin/alloco`, "utf8"), "previous");
  });

  it("rejects mixed modes and unsupported CLI targets before fetching anything", () => {
    for (const args of [
      ["--cli", "--server"],
      ["--server", "--cli"],
      ["--cli", "--image", "x"],
      ["--cli"],
    ]) {
      const result = shim(args, args.length === 1 ? { ARCH: "riscv64" } : {});
      assert.strictEqual(result.status, 1);
      assert.deepStrictEqual(result.calls, []);
    }
    const dry = shim(["--cli", "--dry-run"]);
    assert.strictEqual(dry.status, 0, dry.stderr);
    assert.isFalse(NodeFS.existsSync(`${dry.dir}/.local`));
    assert.deepStrictEqual(dry.calls, []);
  });

  it("resolves latest once and passes the same manifest to the pinned image", () => {
    const image = `registry.example/alloco@sha256:${"a".repeat(64)}`;
    const result = shim(["--server", "--node-addresses", "203.0.113.7"], { MANIFEST_BODY: PRETTY });
    assert.strictEqual(result.status, 0, result.stderr);
    assert.strictEqual(result.stdout, '{"name":"alloco"}\n');
    const bound = bindsOf(result.run)
      .find((bind) => bind.endsWith(":/manifest.json:ro"))
      ?.split(":")[0];
    assert.isDefined(bound);
    assert.deepStrictEqual(
      result.calls.filter((call) => call.startsWith("curl ")),
      [`curl -fsSL --proto =https ${LATEST} -o ${bound}`],
    );
    assert.isFalse(NodeFS.existsSync(bound ?? ""));
    assert.include(result.calls, `docker image inspect ${image}`);
    assert.strictEqual(result.run[result.run.indexOf("install") - 2], image);
    assert.deepStrictEqual(installArgs(result.run), [
      "--manifest",
      "/manifest.json",
      "--node-addresses",
      "203.0.113.7",
    ]);
  });

  it("pins a local release without downloading latest", () => {
    const local = shim(["--manifest=release file.json", "--dry-run"], {}, (dir) =>
      NodeFS.writeFileSync(`${dir}/release file.json`, PRETTY),
    );
    assert.strictEqual(local.status, 0, local.stderr);
    assert.isFalse(local.calls.some((call) => call.startsWith("curl")));
    assert.include(local.run, `registry.example/alloco@sha256:${"a".repeat(64)}`);
    assert.include(bindsOf(local.run), `${local.dir}/release file.json:/manifest.json:ro`);
  });

  it("rejects malformed or unpinned manifests before pulling or running an image", () => {
    for (const body of [
      "",
      "not JSON",
      "{}",
      PRETTY + PRETTY,
      PRETTY.replace(/"alloco": ".*"/u, '"alloco": "registry.example/alloco:latest"'),
      PRETTY.replace("registry.example/alloco", "--privileged"),
    ]) {
      const result = shim([], { MANIFEST_BODY: body });
      assert.strictEqual(result.status, 1, body);
      assert.include(result.stderr, "digest-pinned images.alloco");
      assert.isFalse(result.calls.some((call) => /^docker (image|pull|run)/u.test(call)));
    }
  });

  it("respects explicit image and HTTPS manifest overrides", () => {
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

    const downloaded = shim(["--manifest", MANIFEST_URL], {
      MANIFEST_BODY: PRETTY,
    });
    assert.strictEqual(downloaded.status, 0, downloaded.stderr);
    const download = bindsOf(downloaded.run)
      .find((bind) => bind.endsWith(":/manifest.json:ro"))
      ?.split(":")[0];
    assert.include(downloaded.calls, `curl -fsSL --proto =https ${MANIFEST_URL} -o ${download}`);
    assert.include(downloaded.run, `registry.example/alloco@sha256:${"a".repeat(64)}`);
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
    const offline = shim(["--manifest", MANIFEST_URL], {}, (dir) => {
      NodeFS.unlinkSync(`${dir}/bin/curl`);
      NodeFS.writeFileSync(`${dir}/bin/curl`, "#!/usr/bin/env bash\nexit 22\n", { mode: 0o755 });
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
