import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodeProcess from "node:process";
import * as NodeURL from "node:url";

import { afterAll, assert, describe, it } from "@effect/vitest";

const REPO = NodeURL.fileURLToPath(new URL("../../../../", import.meta.url));
const INSTALLER = `${REPO}install/install.sh`;
const LATEST = "https://github.com/xpdustry/alloco/releases/latest/download/manifest.json";
const MANIFEST_URL = "https://example.com/release/manifest.json";

const scratch = NodeFS.mkdtempSync(`${NodeOS.tmpdir()}/alloco-shim-`);
afterAll(() => NodeFS.rmSync(scratch, { recursive: true, force: true }));
let runs = 0;

/**
 * `ctr`, `curl` and `id` stand-ins: each says what it was asked in `calls`, and `curl` serves the
 * manifest or the requested CLI asset. `ctr run` copies out an `alloco` that keeps its arguments one
 * a line in `run` and the manifest it was given in `manifest`.
 * `ln` and `mkdir` stay off the host's own `/usr/local/bin`.
 */
const STUBS = {
  ctr: `#!/usr/bin/env bash
printf 'ctr %s\\n' "$*" >>"$STUB/calls"
case "$1 \${2:-}" in
  version*) exit "\${CONTAINERD_DOWN:-0}" ;;
  "images ls") [[ -n \${IMAGE_MISSING:-} ]] || echo "\${4#name==}" ;;
  run*)
    [[ -z \${NO_BINARY:-} ]] || exit 1
    out="$*" && out=\${out#*src=}
    cat >"\${out%%,*}/alloco" <<'ALLOCO'
#!/usr/bin/env bash
[[ $1 != --version ]] || { echo "alloco v0.1.0"; exit; }
printf '%s\\n' "$@" >"$STUB/run"
dirname "$0" >"$STUB/stage"
while [[ $# -gt 0 ]]; do [[ $1 != --manifest ]] || cat "$2" >"$STUB/manifest"; shift; done
printf '{"name":"alloco"}\\n' && exit "\${RUN_EXIT:-0}"
ALLOCO
    chmod +x "\${out%%,*}/alloco" ;;
esac`,
  ln: `#!/usr/bin/env bash
printf 'ln %s\\n' "$*" >>"$STUB/calls"`,
  mkdir: `#!/usr/bin/env bash
[[ "\${!#}" != /usr/local/bin ]] || exit 0
PATH=\${PATH#*:}
exec mkdir "$@"`,
  systemctl: `#!/usr/bin/env bash
exit 0`,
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
  /** The arguments of the image's `alloco`, `[]` when it never ran. */
  readonly run: ReadonlyArray<string>;
  /** The manifest it read. */
  readonly manifest: string;
  /** The directory it ran from. */
  readonly stage: string;
  /** The directory the stubs worked in, which `install.sh` may write to as `cwd`. */
  readonly dir: string;
}

/**
 * One `install.sh` run on stubs, as root unless `UID_STUB` says otherwise, its root in its own
 * directory unless `--root` names one.
 */
const shim = (
  args: ReadonlyArray<string>,
  env: Record<string, string> = {},
  prepare?: (dir: string) => void,
): Shim => {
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
  const { status, stdout, stderr } = NodeChildProcess.spawnSync("bash", [INSTALLER, ...rooted], {
    encoding: "utf8",
    cwd: dir,
    env: { PATH: path, STUB: dir, HOME: dir, ...env },
    timeout: 20_000,
  });
  const lines = (file: string) =>
    NodeFS.existsSync(`${dir}/${file}`)
      ? NodeFS.readFileSync(`${dir}/${file}`, "utf8").trimEnd().split("\n")
      : [];
  return {
    status,
    stdout,
    stderr,
    calls: lines("calls"),
    run: lines("run"),
    manifest: lines("manifest").join("\n"),
    stage: lines("stage").join(""),
    dir,
  };
};

/** What the image's `alloco` was told, past the socket and root. */
const installArgs = (run: ReadonlyArray<string>) => {
  assert.deepStrictEqual(run.slice(0, 2), ["install", "--socket"]);
  const rest = run.slice(3);
  const root = rest.indexOf("--root");
  const ended = rest.indexOf("--");
  return root < 0 || (ended >= 0 && ended < root) ? rest : rest.toSpliced(root, 2);
};

/** The image whose binary was copied out. */
const imageOf = ({ calls }: Shim) =>
  calls
    .find((call) => call.startsWith("ctr run "))
    ?.split(" ")
    .at(-5);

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
      // curl holds redirects to the protocols of `--proto` too.
      assert.isTrue(result.calls.every((call) => call.startsWith("curl -fsSL --proto =https ")));
      const bin = `${result.dir}/.local/bin`;
      assert.deepStrictEqual(NodeFS.readdirSync(bin), ["alloco"]);
      assert.strictEqual(NodeFS.statSync(`${bin}/alloco`).mode & 0o777, 0o755);
    }
  });

  it("keeps the previous CLI when it cannot fetch, verify, run or replace it", () => {
    const asset = "alloco-linux-x64";
    const digest = (body: string) => NodeCrypto.createHash("sha256").update(body).digest("hex");
    const good = "#!/bin/sh\nexit 0\n";
    const broken = "#!/bin/sh\nexit 1\n";
    const cases: ReadonlyArray<
      readonly [why: string, body: string | null, checksum: string, says: string]
    > = [
      ["another binary's checksum", good, `${digest(broken)}  ${asset}\n`, "SHA-256 mismatch"],
      ["another file's checksum", good, `${digest(good)}  other\n`, "SHA-256 mismatch"],
      ["a binary that does not run", broken, `${digest(broken)}  ${asset}\n`, "does not run on"],
      ["a download that fails", null, `${digest(good)}  ${asset}\n`, asset],
    ];
    for (const [why, body, checksum, says] of cases) {
      const result = shim(["--cli"], {}, (dir) => {
        NodeFS.mkdirSync(`${dir}/.local/bin`, { recursive: true });
        NodeFS.writeFileSync(`${dir}/.local/bin/alloco`, "previous");
        if (body !== null) NodeFS.writeFileSync(`${dir}/${asset}`, body);
        NodeFS.writeFileSync(`${dir}/${asset}.sha256`, checksum);
      });
      assert.notStrictEqual(result.status, 0, why);
      assert.include(result.stderr, says, why);
      const bin = `${result.dir}/.local/bin`;
      assert.deepStrictEqual(NodeFS.readdirSync(bin), ["alloco"], why);
      assert.strictEqual(NodeFS.readFileSync(`${bin}/alloco`, "utf8"), "previous", why);
    }
  });

  it("says so when it cannot write to the CLI's directory", { tags: ["unprivileged"] }, () => {
    const result = shim(["--cli"], {}, (dir) => {
      NodeFS.mkdirSync(`${dir}/.local/bin`, { recursive: true });
      NodeFS.writeFileSync(`${dir}/.local/bin/alloco`, "previous");
      NodeFS.chmodSync(`${dir}/.local/bin`, 0o500);
    });
    const bin = `${result.dir}/.local/bin`;
    NodeFS.chmodSync(bin, 0o700);
    assert.strictEqual(result.status, 1);
    assert.include(result.stderr, "Permission denied");
    assert.deepStrictEqual(result.calls, []);
    assert.deepStrictEqual(NodeFS.readdirSync(bin), ["alloco"]);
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
    const fetched = result.calls.filter((call) => call.startsWith("curl "));
    assert.lengthOf(fetched, 1);
    assert.include(fetched[0], `curl -fsSL --proto =https ${LATEST} -o `);
    assert.strictEqual(result.manifest, PRETTY.trimEnd());
    assert.isFalse(NodeFS.existsSync(result.stage), "its copy is gone");
    assert.include(result.calls, `ctr images ls -q name==${image}`);
    assert.strictEqual(imageOf(result), image);
    const args = installArgs(result.run);
    assert.deepStrictEqual(
      [args[0], ...args.slice(2)],
      ["--manifest", "--node-addresses", "203.0.113.7"],
    );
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
      `${local.dir}/release/manifest.json`,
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
    assert.strictEqual(imageOf(downloaded), `registry.example/alloco@sha256:${"a".repeat(64)}`);
  });

  it("refuses an empty value rather than falling back to a default", () => {
    for (const flag of ["--image", "--manifest", "--root"]) {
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

  it("reads --flag=value as --flag value, and takes --dry-run only alone", () => {
    const root = `${scratch}/eq-root`;
    const dry = shim([`--root=${root}`, "--image=registry.example/alloco:2", "--dry-run"]);
    assert.strictEqual(dry.status, 0, dry.stderr);
    assert.isFalse(NodeFS.existsSync(root));
    assert.deepStrictEqual(dry.run.slice(3), [
      "--dry-run",
      "--root",
      root,
      "--image",
      "registry.example/alloco:2",
    ]);
    for (const args of [["--dry-run=false"], ["--no-dry-run"], ["--dry-run", "false"]]) {
      const refused = shim(["--image", "x", ...args]);
      assert.strictEqual(refused.status, 1, args.join(" "));
      assert.include(refused.stderr, "pass --dry-run alone, without a value");
      assert.deepStrictEqual(refused.calls, []);
    }
    // Past `--`, nothing is the shim's: alloco install reads it as given.
    const ended = shim(["--image", "x", "--", "--dry-run"]);
    assert.deepStrictEqual(installArgs(ended.run), ["--image", "x", "--", "--dry-run"]);
  });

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

  it("runs the image's alloco from a directory it removes, in the root once made", () => {
    const root = `${scratch}/roots/node-one`;
    const dry = shim(["--image", "x", "--root", root, "--dry-run"]);
    assert.strictEqual(dry.status, 0, dry.stderr);
    assert.isFalse(NodeFS.existsSync(root));
    assert.isFalse(NodeFS.existsSync(dry.stage));

    const real = shim(["--image", "x", "--root", root]);
    assert.strictEqual(real.status, 0, real.stderr);
    assert.isTrue(real.stage.startsWith(`${root}/.install.`), real.stage);
    assert.deepStrictEqual(NodeFS.readdirSync(root), []);
    // Traversable, not listable: a log shipper reaches the gateway's logs and nothing else.
    assert.strictEqual(NodeFS.statSync(root).mode & 0o777, 0o711);
    // An existing root keeps its mode: it may be shared.
    NodeFS.chmodSync(root, 0o755);
    assert.strictEqual(shim(["--image", "x", "--root", root]).status, 0);
    assert.strictEqual(NodeFS.statSync(root).mode & 0o777, 0o755);

    const missing = shim(["--image", "x", "--root", root], { NO_BINARY: "1" });
    assert.strictEqual(missing.status, 1);
    assert.include(missing.stderr, "cannot copy alloco out of docker.io/library/x:latest");
    assert.deepStrictEqual(NodeFS.readdirSync(root), []);
  });

  it("refuses a root that another user can change, before it runs anything from it", () => {
    const root = `${scratch}/roots/open`;
    NodeFS.mkdirSync(root, { recursive: true });
    NodeFS.chmodSync(root, 0o775);
    const refused = shim(["--image", "x", "--root", root]);
    assert.strictEqual(refused.status, 1);
    assert.include(refused.stderr, `another user can change ${root}`);
    assert.deepStrictEqual(refused.run, []);
    const dry = shim(["--image", "x", "--root", root, "--dry-run"]);
    assert.strictEqual(dry.status, 0, dry.stderr);
    assert.include(dry.stderr, `warning: another user can change ${root}`);
  });

  it("only removes its own temporary files, whatever the environment has", () => {
    const kept = `${scratch}/kept`;
    NodeFS.mkdirSync(kept);
    const done = shim(["--image", "x"], { download: kept, stage: kept });
    assert.strictEqual(done.status, 0, done.stderr);
    assert.isTrue(NodeFS.existsSync(kept));
  });

  it("ends as alloco install does, linking alloco only after an install", () => {
    const linked = ({ calls }: Shim) => calls.filter((call) => call.startsWith("ln "));
    const failed = shim(["--image", "x"], { RUN_EXIT: "2" });
    assert.strictEqual(failed.status, 2);
    assert.deepStrictEqual(linked(failed), []);
    const dry = shim(["--image", "x", "--dry-run"]);
    assert.deepStrictEqual(linked(dry), []);
    const done = shim(["--image", "x"]);
    assert.deepStrictEqual(linked(done), [
      `ln -sfn -- ${done.dir}/root/bin/alloco /usr/local/bin/alloco`,
    ]);
  });
});
