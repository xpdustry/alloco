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
 * `ctr`, `curl` and `id` stand-ins: each says what it was asked in `calls`, `ctr run` keeps its
 * arguments one a line in `run` and the manifest it mounts in `manifest`, and `curl` serves the
 * manifest or the requested CLI asset. `ln` stays off the host's own `/usr/local/bin`.
 */
const STUBS = {
  ctr: `#!/usr/bin/env bash
printf 'ctr %s\\n' "$*" >>"$STUB/calls"
case "$1 \${2:-}" in
  version*) exit "\${CONTAINERD_DOWN:-0}" ;;
  "images ls") [[ -n \${IMAGE_MISSING:-} ]] || echo "\${4#name==}" ;;
  run*)
    printf '%s\\n' "$@" >"$STUB/run"
    for arg; do
      [[ $arg != type=bind,src=*,dst=/manifest.json,* ]] || { arg=\${arg#*src=}; cat "\${arg%%,*}" >"$STUB/manifest"; }
    done
    printf '{"name":"alloco"}\\n' && exit "\${RUN_EXIT:-0}" ;;
esac`,
  ln: `#!/usr/bin/env bash
printf 'ln %s\\n' "$*" >>"$STUB/calls"`,
  systemctl: `#!/usr/bin/env bash
exit 0`,
  docker: `#!/usr/bin/env bash
[[ "$1 $2" == "--host unix:///var/run/docker.sock" ]] || { echo "asked another daemon: $*" >&2; exit 9; }
shift 2
case "$*" in
  info) exit "\${DOCKER_EXIT:-0}" ;;
  "ps -aq --filter label=alloco.installation") printf '%s' "\${DOCKER_LABELLED_IDS:-\${DOCKER_LABELLED:+ids}}" ;;
  "ps -aq --filter label=org.opencontainers.image.title=alloco")
    [[ -z \${DOCKER_NODE_PS_FAIL:-} ]] || exit 1
    printf '%s' "\${DOCKER_NODE_DATA:+node1}" ;;
  "inspect --format {{range"*) printf '%s\\n' "$DOCKER_NODE_DATA" ;;
  "inspect --format {{with"*) printf '%s\\n' "\${DOCKER_GATEWAY_DATA:-}" ;;
  "inspect --format {{printf"*)
    [[ -z \${DOCKER_INSPECT_FAIL:-} || "$*" != *"$DOCKER_INSPECT_FAIL" ]] || exit 1
    printf '%s\\n' "$DOCKER_LABELLED" ;;
  "network ls"*) printf '%s' "\${DOCKER_NETWORKS:-}" ;;
esac
exit "\${DOCKER_EXIT:-0}"`,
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
  /** `ctr run`'s arguments, `[]` when it never ran. */
  readonly run: ReadonlyArray<string>;
  /** The manifest the container read. */
  readonly manifest: string;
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
  const manifest = lines("manifest").join("\n");
  return { status, stdout, stderr, calls: lines("calls"), run: lines("run"), manifest, dir };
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

/** The binds of a `ctr run`, as `source:target:mode`. */
const bindsOf = (run: ReadonlyArray<string>) =>
  run.flatMap((arg, index) =>
    run[index - 1] === "--mount"
      ? [arg.replace(/^type=bind,src=(.*),dst=(.*),options=rbind:rslave:(r[ow])$/u, "$1:$2:$3")]
      : [],
  );

/** The image a `ctr run` starts, which comes before the container's ID and `alloco install`. */
const imageOf = (run: ReadonlyArray<string>) => run[run.indexOf("install") - 3];

/** What `ctr run` hands `alloco install` past the socket and root. */
const installArgs = (run: ReadonlyArray<string>) => {
  const args = run.slice(run.indexOf("install") + 1);
  assert.deepStrictEqual(args.slice(0, 2), ["--contained", "--socket"]);
  const rest = args.slice(3);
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
  it("helps without containerd or root", () => {
    const help = shim(["--help"], { UID_STUB: "1000" });
    assert.strictEqual(help.status, 0, help.stderr);
    assert.include(help.stdout, "install.sh --cli");
    assert.include(help.stdout, "--server");
    assert.include(help.stdout, "alloco-node install --help");
    assert.deepStrictEqual(help.calls, []);
  });

  it("installs the matching verified CLI without root or containerd", () => {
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

  it("says how to remove only the Docker containers that belong to the root", () => {
    const docker = "docker --host unix:///var/run/docker.sock";
    const left = {
      DOCKER_NODE_DATA: "/srv/alloco/data",
      DOCKER_LABELLED: [
        "gate1 ins_a gateway /srv/alloco/run/gateway",
        "serv1 ins_a server",
        "probe1 ins_a helper",
        "gate2 ins_b gateway /srv/alloco-two/run/gateway",
        "serv2 ins_b server",
        "serv3 ins_c server",
      ].join("\n"),
      DOCKER_NETWORKS: "net1 ins_a\nnet2 ins_b\n",
      DOCKER_GATEWAY_DATA: "ins_a.gateway.data /var/lib/docker/volumes/ins_a.gateway.data/_data",
    };
    const args = ["--image", "x/y:1", "--root", "/srv/alloco"];
    const refused = shim([...args, "--reconfigure"], left);
    assert.strictEqual(refused.status, 1);
    const lines = refused.stderr.split("\n");
    const commands = lines
      .filter((line) => line.startsWith("  "))
      .map((line) => line.replace(/docker-\d{14}$/u, "docker-TIME"));
    const volumes = "/srv/alloco/engine/volumes";
    assert.deepStrictEqual(commands, [
      `  ${docker} stop node1`,
      `  ${docker} rm -f probe1`,
      `  ${docker} stop -t 120 gate1 serv1`,
      "  cp -a /srv/alloco/data /srv/alloco/data.docker-TIME",
      `  install -d -m 0700 /srv/alloco/engine ${volumes} ${volumes}/ins_a.gateway.data`,
      `  cp -aT /var/lib/docker/volumes/ins_a.gateway.data/_data ${volumes}/ins_a.gateway.data/data`,
      `  ${docker} rm node1 gate1 serv1`,
      `  ${docker} network rm net1`,
      `  ${docker} inspect serv3`,
    ]);
    assert.include(refused.stderr, "Stop every server in the panel first, so that games save.");
    assert.include(refused.stderr, "Images that this node built from Git do not move.");
    assert.include(refused.stderr, "run install.sh again with --reconfigure");
    assert.deepStrictEqual(refused.run, []);
    const dry = shim([...args, "--dry-run"], left);
    assert.strictEqual(dry.status, 0, dry.stderr);
    assert.include(dry.stderr, "warning: This release requires containerd");
  });

  it("only offers to inspect Docker containers it cannot tie to a root", () => {
    const unknown = shim(["--image", "x/y:1"], {
      DOCKER_LABELLED: "serv1 ins_a server",
      DOCKER_NETWORKS: "net1 ins_a\n",
    });
    assert.strictEqual(unknown.status, 1);
    assert.include(unknown.stderr, "may belong to another installation: serv1 net1");
    assert.notMatch(unknown.stderr, /docker \S+ \S+ (?:stop|rm|network rm)/u);
    const others = shim(["--image", "x/y:1"], {
      DOCKER_NODE_DATA: "/srv/alloco-two/data",
      DOCKER_LABELLED: "gate2 ins_b gateway /srv/alloco-two/run/gateway",
    });
    assert.strictEqual(others.status, 0, others.stderr);
    const stopped = shim(["--image", "x/y:1"], { DOCKER_EXIT: "1" });
    assert.strictEqual(stopped.status, 0, stopped.stderr);
  });

  it("does not cross nested roots and preserves known leftovers on inspect failures", () => {
    const nested = shim(["--image", "x/y:1", "--root", "/srv/alloco", "--dry-run"], {
      DOCKER_LABELLED: [
        "gate1 ins_blue gateway /srv/alloco/blue/run/gateway",
        "serv1 ins_blue server",
      ].join("\n"),
      DOCKER_NETWORKS: "net_blue ins_blue\n",
    });
    assert.strictEqual(nested.status, 0, nested.stderr);
    assert.notInclude(nested.stderr, "warning:");

    const partial = shim(["--image", "x/y:1", "--root", "/srv/alloco"], {
      DOCKER_NODE_DATA: "/srv/alloco/data",
      DOCKER_LABELLED_IDS: "gone1",
      DOCKER_INSPECT_FAIL: "gone1",
    });
    assert.strictEqual(partial.status, 1);
    assert.include(partial.stderr, "stop node1");
    assert.include(partial.stderr, "Docker did not finish inspecting every Alloco container");

    const firstPsFail = shim(["--image", "x/y:1", "--root", "/srv/alloco"], {
      DOCKER_NODE_PS_FAIL: "1",
      DOCKER_LABELLED: "gate1 ins_a gateway /srv/alloco/run/gateway",
    });
    assert.strictEqual(firstPsFail.status, 1);
    assert.include(firstPsFail.stderr, "stop -t 120 gate1");
    assert.include(firstPsFail.stderr, "Docker did not finish inspecting every Alloco container");
  });

  it("resolves latest once and passes the same manifest to the pinned image", () => {
    const image = `registry.example/alloco@sha256:${"a".repeat(64)}`;
    const result = shim(["--server", "--node-addresses", "203.0.113.7"], { MANIFEST_BODY: PRETTY });
    assert.strictEqual(result.status, 0, result.stderr);
    assert.strictEqual(result.stdout, '{"name":"alloco"}\n');
    const fetched = result.calls.filter((call) => call.startsWith("curl "));
    assert.lengthOf(fetched, 1);
    assert.include(fetched[0], `curl -fsSL --proto =https ${LATEST} -o `);
    assert.strictEqual(result.manifest, PRETTY.trimEnd());
    const bound = bindsOf(result.run).find((bind) => bind.endsWith(":/manifest.json:ro"));
    assert.isFalse(NodeFS.existsSync(bound?.split(":")[0] ?? "/"), "its copy is gone");
    assert.include(result.calls, `ctr images ls -q name==${image}`);
    assert.strictEqual(imageOf(result.run), image);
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
    assert.strictEqual(local.manifest, PRETTY.trimEnd());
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
      assert.isFalse(result.calls.some((call) => /^ctr (images|run)/u.test(call)));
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
    assert.strictEqual(local.manifest, PRETTY.trimEnd());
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
    assert.isTrue(
      downloaded.calls.some((call) =>
        call.startsWith(`curl -fsSL --proto =https ${MANIFEST_URL} -o `),
      ),
    );
    assert.strictEqual(downloaded.manifest, PRETTY.trimEnd());
    assert.include(downloaded.run, `registry.example/alloco@sha256:${"a".repeat(64)}`);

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
      assert.strictEqual(imageOf(dry.run), "registry.example/alloco:2");
      assert.deepStrictEqual(dry.run.slice(dry.run.indexOf("install") + 4), [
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
      assert.strictEqual(manifest.manifest, PRETTY.trimEnd());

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

  it("pulls the image by its full reference, only when containerd does not have it", () => {
    const missing = shim(["--image", "registry.example/alloco:1"], { IMAGE_MISSING: "1" });
    assert.strictEqual(missing.status, 0, missing.stderr);
    assert.include(missing.calls, "ctr images pull registry.example/alloco:1");
    const short = shim(["--image", "alloco"], { IMAGE_MISSING: "1" });
    assert.include(short.calls, "ctr images pull docker.io/library/alloco:latest");
    const present = shim(["--image", "registry.example/alloco:1"]);
    assert.isFalse(present.calls.some((call) => call.startsWith("ctr images pull")));
  });

  it("runs as root against a containerd that answers, unless only dry-running", () => {
    const user = shim(["--image", "x"], { UID_STUB: "1000" });
    assert.strictEqual(user.status, 1);
    assert.include(user.stderr, "run as root");
    assert.deepStrictEqual(user.calls, []);
    const dry = shim(["--image", "x", "--dry-run"], { UID_STUB: "1000" });
    assert.strictEqual(dry.status, 0, dry.stderr);
    const down = shim(["--image", "x"], { CONTAINERD_DOWN: "1" });
    assert.strictEqual(down.status, 1);
    assert.include(down.stderr, "containerd does not answer at ");
    assert.deepStrictEqual(down.run, []);
  });

  it("refuses a root it cannot bind, before making anything", () => {
    const refused = shim(["--image", "x", "--root", "/srv/../etc"]);
    assert.strictEqual(refused.status, 1);
    assert.include(refused.stderr, "--root must be an absolute path");
    assert.deepStrictEqual(refused.run, []);
    const spaced = shim(["--image", "x", "--root", `${scratch}/node one`]);
    assert.include(spaced.stderr, "--root must be an absolute path", "`ctr --mount` splits it");
    assert.deepStrictEqual(spaced.run, []);
  });

  it("binds host paths as they are, never /, read-only for a dry run, the root once made", () => {
    const root = `${scratch}/roots/node-one`;
    const dry = shim(["--image", "x", "--root", root, "--dry-run"]);
    assert.strictEqual(dry.status, 0, dry.stderr);
    assert.isFalse(NodeFS.existsSync(root));
    const dryBinds = bindsOf(dry.run);
    assert.isTrue(
      dryBinds.every((bind) => bind.endsWith(":ro")),
      dryBinds.join(" "),
    );
    assert.isFalse(dryBinds.some((bind) => bind.startsWith(`${root}:`)));

    const real = shim(["--image", "x", "--root", root], {
      ALLOCO_ORIGINS: "https://alloco.example.com",
    });
    assert.strictEqual(real.status, 0, real.stderr);
    // Traversable, not listable: a log shipper reaches the gateway's logs and nothing else.
    assert.strictEqual(NodeFS.statSync(root).mode & 0o777, 0o711);
    const binds = bindsOf(real.run);
    assert.includeMembers(binds, [
      `${root}:${root}:rw`,
      "/run/containerd:/run/containerd:ro",
      "/sys:/sys:ro",
    ]);
    // Everything alloco keeps is under the root.
    for (const dir of ["/run", "/var/log", "/etc/tmpfiles.d"]) {
      assert.isFalse(
        binds.some((bind) => bind.startsWith(`${dir}:`)),
        dir,
      );
    }
    for (const bind of binds) {
      const [source, target] = bind.split(":");
      assert.notStrictEqual(source, "/", bind);
      assert.isTrue(target === "/manifest.json" || target === source, bind);
    }
    assert.includeMembers(
      [...real.run],
      ["--rm", "--net-host", "--env", "ALLOCO_ORIGINS=https://alloco.example.com"],
    );

    // An existing root keeps its mode: it may be shared.
    NodeFS.chmodSync(root, 0o755);
    const kept = shim(["--image", "x", "--root", root, "--dry-run"]);
    assert.include(bindsOf(kept.run), `${root}:${root}:ro`);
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
    assert.include(bindsOf(real.run), `${logs}:${logs}:rw`);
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

  it("ends as alloco install does, linking alloco-node only after an install", () => {
    const linked = ({ calls }: Shim) => calls.filter((call) => call.startsWith("ln "));
    const failed = shim(["--image", "x"], { RUN_EXIT: "2" });
    assert.strictEqual(failed.status, 2);
    assert.deepStrictEqual(linked(failed), []);
    const dry = shim(["--image", "x", "--dry-run"]);
    assert.deepStrictEqual(linked(dry), []);
    const done = shim(["--image", "x"]);
    assert.deepStrictEqual(linked(done), [
      `ln -sfn -- ${done.dir}/root/bin/alloco-node /usr/local/bin/alloco-node`,
    ]);
  });
});
