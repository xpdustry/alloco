import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodeProcess from "node:process";

import { FileMode, Ids, Ownership } from "@alloco/contract";
import type { Recipe } from "@alloco/contract/recipe-format";
import * as ConsoleBroker from "@alloco/runtime/console/ConsoleBroker.ts";
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import type { ContainerId, EnvValue } from "@alloco/runtime/engine/EngineTypes.ts";
import * as FakeEngine from "@alloco/runtime/engine/FakeEngine.ts";
import * as FakeHost from "@alloco/runtime/host/FakeHost.ts";
import { Host, layer as hostLayer } from "@alloco/runtime/host/Host.ts";
import * as TestWorker from "@alloco/runtime/worker/TestWorker.ts";
import { WorkerRunner } from "@alloco/runtime/worker/WorkerRunner.ts";
import * as Specs from "@alloco/runtime/worker/WorkerSpecs.ts";
import * as BunFileSystem from "@effect/platform-bun/BunFileSystem";
import * as BunPath from "@effect/platform-bun/BunPath";
import { assert, describe, it, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as Parser from "./format/Parser.ts";
import * as RecipeRunner from "./RecipeRunner.ts";
import * as StepCompiler from "./StepCompiler.ts";

const PAPER = `
slug: paper
name: Paper
description: A Minecraft server.
version: "1.21"
runtime:
  image: eclipse-temurin:21-jre
  user: { uid: 1000, gid: 1000 }
  cmd: [java, -Xmx1G, -jar, server.jar, nogui]
  workingDir: /data
  console: true
  stopGraceSeconds: 30
limits: { cpuMillis: 2000, memoryMiB: 2048 }
ports:
  - { name: game, containerPort: 25565 }
volumes:
  - name: data
    target: /data
    shareGroup: { name: minecraft, gid: 5000 }
variables:
  MC_VERSION: { default: "1.21.4" }
  RCON_PASSWORD: { required: true, secret: true }
keyPatches:
  - target: /data/server.properties
    format: properties
    entries: [{ key: server-port, value: 25565 }]
readiness:
  doneLine: ")! For help, type"
  timeoutMs: 120000
lifecycle:
  save: { command: save-all flush, doneLine: Saved the game }
  stop: [stop]
wipe:
  - { volume: data, path: libraries }
  - { volume: data, path: paper.jar }
install:
  - name: Download Paper
    shell:
      script: |
        build=$(curl -fsSL "https://api.papermc.io/v2/projects/paper/versions/$MC_VERSION" | jq -r '.builds[-1]')
        curl -fsSL -o server.jar "https://api.papermc.io/v2/projects/paper/versions/$MC_VERSION/builds/$build/downloads/paper-$MC_VERSION-$build.jar"
  - name: Accept EULA
    shell:
      image: runtime
      script: echo eula=true > eula.txt
`;

const MINDUSTRY = `
slug: mindustry
name: Mindustry
runtime:
  image: eclipse-temurin:17-jre
  user: { uid: 1000, gid: 1000 }
  cmd: [java, -jar, server.jar]
  workingDir: /srv
  console: true
volumes:
  - { name: srv, target: /srv }
readiness:
  doneLine: Server loaded. Type 'help' for help.
install:
  - github_release:
      repo: Anuken/Mindustry
      assetPattern: '^server-release\\.jar$'
      dest: /srv/server.jar
`;

const VALHEIM = `
slug: valheim
name: Valheim
runtime:
  image: debian:bookworm-slim
  user: { uid: 1000, gid: 1000 }
  cmd: [./valheim_server.x86_64, -name, alloco, -port, "2456"]
  workingDir: /game
ports:
  - { name: game, containerPort: 2456, protocol: udp }
  - { name: query, containerPort: 2457, protocol: udp }
volumes:
  - { name: game, target: /game }
  - { name: worlds, target: /game/worlds }
variables:
  STEAM_USER: {}
  STEAM_PASS: { secret: true }
install:
  - steamcmd: { appId: 896660, installDir: /game, validate: true, login: { username: STEAM_USER, password: STEAM_PASS } }
update:
  - steamcmd: { appId: 896660, installDir: /game, beta: public-test }
`;

const yamlQuoted = (text: string) => `'${text.replaceAll("'", "''")}'`;

const parsed = (text: string): Parser.ParsedRecipe => {
  const result = Parser.parse(text);
  if (Result.isFailure(result)) throw new Error(result.failure.message);
  return result.success;
};

const issuesOf = (text: string): ReadonlyArray<string> => {
  const result = Parser.parseNew(text);
  return Result.isFailure(result) ? result.failure.issues : [];
};

const valid = (yaml: string) => Result.isSuccess(Parser.parse(yaml));

const paper = parsed(PAPER).recipe;

const OPERATION = Ids.OperationId.make("op_01jz0000000000000000000000");
const UNIT = Ids.UnitId.make("unt_01jz0000000000000000000000");
const INSTALLER = "alloco/installer@sha256:1";
const RUNTIME = "eclipse-temurin@sha256:2";

const values = (recipe: Recipe, given: Readonly<Record<string, string>> = {}) => {
  const resolved = StepCompiler.resolveValues(recipe, given, "v1");
  if (Result.isFailure(resolved)) throw new Error(resolved.failure.message);
  return resolved.success;
};

const inputsFor = (recipe: Recipe, given: Readonly<Record<string, string>> = {}) => ({
  images: { installer: INSTALLER, runtime: RUNTIME },
  volumes: Arr.map(recipe.volumes, (volume) => ({
    name: volume.name,
    engineVolume: `alloco.test.${volume.name}`,
  })),
  values: values(recipe, given),
  network: { mode: "bridge", network: "bridge" } as const,
  unit: UNIT,
});

const compiled = (recipe: Recipe, phase: "install" | "update" | "reinstall", given = {}) => {
  const steps = StepCompiler.compile(recipe, phase, inputsFor(recipe, given));
  if (Result.isFailure(steps)) throw new Error(steps.failure.message);
  return steps.success;
};

const plain = (value: EnvValue | undefined) =>
  value === undefined || typeof value === "string" ? value : Redacted.value(value.secret);

describe("recipes/format/Parser", () => {
  it("parses game recipes and fills finite defaults", () => {
    assert.deepStrictEqual(paper.limits, { cpuMillis: 2000, memoryMiB: 2048, pidsLimit: 512 });
    assert.deepStrictEqual(paper.ports, [
      { name: "game", containerPort: 25565, protocol: "tcp", http: false },
    ]);
    assert.strictEqual(paper.install.length, 2);
    assert.strictEqual(paper.variables["RCON_PASSWORD"]?.secret, true);

    const mindustry = parsed(MINDUSTRY).recipe;
    assert.deepStrictEqual(mindustry.limits, { cpuMillis: 1000, memoryMiB: 1024, pidsLimit: 512 });
    assert.deepStrictEqual(mindustry.lifecycle, { stop: [] });
    assert.deepStrictEqual(mindustry.tmpfs, []);

    const valheim = parsed(VALHEIM).recipe;
    assert.isFalse(valheim.runtime.console);
    assert.strictEqual(valheim.volumes.length, 2);
    assert.deepStrictEqual(valheim.wipe, []);

    const withTmpfs = parsed(`
slug: nginx-game
name: Nginx
runtime: { image: nginx:1, user: { uid: 1000, gid: 1000 }, cmd: [nginx], workingDir: /data }
volumes: [{ name: data, target: /data }]
tmpfs:
  - { path: /var/cache/nginx }
  - { path: /run/nginx, sizeMiB: 16, mode: "0755" }
install: [{ shell: { script: "true" } }]
`).recipe;
    assert.deepStrictEqual(withTmpfs.tmpfs, [
      { path: "/var/cache/nginx", sizeMiB: 64, mode: "1777" },
      { path: "/run/nginx", sizeMiB: 16, mode: "0755" },
    ]);
    const spec = StepCompiler.runtimeSpec(withTmpfs, {
      name: "alloco.test.nginx",
      image: "nginx@sha256:1",
      volumes: [{ name: "data", engineVolume: "alloco.test.data" }],
      values: {},
      network: { mode: "bridge", network: "bridge" },
    });
    assert.isTrue(Result.isSuccess(spec));
    if (Result.isSuccess(spec)) {
      const all = { r: true, w: true, x: true } as const;
      assert.deepStrictEqual(spec.success.tmpfs, [
        {
          path: "/var/cache/nginx",
          sizeBytes: 64 * 1024 * 1024,
          mode: FileMode.tmpfsOf({ owner: all, group: all, other: all, sticky: true }),
        },
        {
          path: "/run/nginx",
          sizeBytes: 16 * 1024 * 1024,
          mode: FileMode.tmpfsOf({
            owner: all,
            group: { r: true, x: true },
            other: { r: true, x: true },
          }),
        },
      ]);
    }
    const dupTmpfs = Parser.parse(`
slug: dup
name: Dup
runtime: { image: nginx:1, user: { uid: 1000, gid: 1000 }, cmd: [nginx], workingDir: /data }
volumes: [{ name: data, target: /data }]
tmpfs: [{ path: /run/nginx }, { path: /run/nginx, sizeMiB: 16 }]
install: [{ shell: { script: "true" } }]
`);
    assert.isTrue(Result.isFailure(dupTmpfs));
  });

  it("reads a saved recipe that sets the retired lifecycle.backup, and refuses a new one", () => {
    const retired = `${PAPER.trimEnd()}\n`.replace("lifecycle:\n", "lifecycle:\n  backup: pause\n");
    const read = Parser.parse(retired);
    assert.deepStrictEqual(Result.getOrThrow(read).recipe, paper);
    assert.deepStrictEqual(
      Parser.problemsOf(retired).map(({ path }) => path),
      [["lifecycle", "backup"]],
    );
  });

  it("hashes the decoded recipe: formatting and key order never make a new revision", () => {
    const reordered = `
name: Mindustry
slug: mindustry   # a comment
volumes: [{ target: /srv, name: srv }]
runtime: { workingDir: /srv, cmd: [java, -jar, server.jar], user: { gid: 1000, uid: 1000 }, image: "eclipse-temurin:17-jre", console: true }
readiness: { doneLine: "Server loaded. Type 'help' for help." }
install:
  - github_release: { dest: /srv/server.jar, assetPattern: '^server-release\\.jar$', repo: Anuken/Mindustry }
`;
    assert.strictEqual(parsed(reordered).hash, parsed(MINDUSTRY).hash);
    assert.match(parsed(MINDUSTRY).hash, /^sha256:[0-9a-f]{64}$/u);
    assert.notStrictEqual(
      parsed(MINDUSTRY.replace("17-jre", "21-jre")).hash,
      parsed(MINDUSTRY).hash,
    );
  });

  it("checks managed file placeholders when saving a recipe", () => {
    const file = (text: string) => `${MINDUSTRY}
managedFiles:
  - target: /srv/config
    content: '${text}'
`;
    assert.include(issuesOf(file("{{not valid}}"))[0] ?? "", "only {{NAME}}");
    assert.deepStrictEqual(issuesOf(file("\\{{not valid}}")), []);
  });

  it("refuses YAML that does not parse, repeats keys or is too large", () => {
    assert.match(issuesOf("slug: [\n")[0] ?? "", /^yaml: /u);
    assert.match(issuesOf("slug: a\nslug: b\n")[0] ?? "", /Map keys must be unique/u);
    assert.deepStrictEqual(issuesOf(`# ${"x".repeat(Parser.MAX_RECIPE_BYTES)}`), [
      `larger than ${Parser.MAX_RECIPE_BYTES} bytes`,
    ]);
    assert.isTrue(issuesOf("- just\n- a list\n").length > 0);
  });

  it("finds a repeated key in any map, and says where", () => {
    const result = Parser.parse(`
slug: a
name: a
runtime: { image: x, user: { uid: 1000, gid: 1000 } }
variables:
  A: {}
  B: {}
  A: {}
`);
    assert.isTrue(Result.isFailure(result));
    if (Result.isSuccess(result)) return;
    assert.deepStrictEqual(result.failure.at, [
      { path: ["variables"], message: "Map keys must be unique: A is repeated at line 8" },
    ]);
  });

  const emptyPorts = (count: number) =>
    `slug: a\nname: a\nruntime: { image: x, user: { uid: 1000, gid: 1000 } }\nports: [${Arr.join(
      Arr.replicate("{}", count),
      ",",
    )}]\n`;

  it("reports at most MAX_PROBLEMS problems, the last saying how many more there are", () => {
    // Each empty port lacks its name and its container port.
    const issues = issuesOf(emptyPorts(300));
    assert.strictEqual(issues.length, Parser.MAX_PROBLEMS);
    assert.strictEqual(issues.at(-1), `and ${600 - Parser.MAX_PROBLEMS + 1} more problems`);
  });

  it("refuses more than MAX_TOKENS tokens before reading them", () => {
    assert.deepStrictEqual(issuesOf(emptyPorts(Parser.MAX_TOKENS)), [
      `more than ${Parser.MAX_TOKENS} YAML tokens: shorten its lists or maps`,
    ]);
  });

  it("refuses an alias in a new recipe, which repeats a long value for one token", () => {
    const aliased =
      "slug: &slug a\nname: *slug\nruntime: { image: x, user: { uid: 1000, gid: 1000 } }\n";
    assert.isTrue(Result.isSuccess(Parser.parse(aliased)), "a saved revision may hold one");
    assert.deepStrictEqual(issuesOf(aliased), [
      "yaml: aliases (*name) are not supported: write the value out where it is used",
    ]);
  });

  it("still reads a saved revision past the limits of a new one", () => {
    const entries = Arr.join(
      Arr.makeBy(100, (index) => `{ key: k${index}, value: v }`),
      ", ",
    );
    const patches = Arr.makeBy(
      12,
      (index) => `  - { target: /data/${index}.ini, format: properties, entries: [${entries}] }`,
    );
    const saved = `slug: a
name: A
runtime: { image: x, user: { uid: 1000, gid: 1000 } }
volumes: [{ name: data, target: /data }]
keyPatches:
${Arr.join(patches, "\n")}
`;
    assert.lengthOf(issuesOf(saved), 1);
    const read = Parser.parse(saved);
    assert.isTrue(
      Result.isSuccess(read),
      Result.isFailure(read) ? Arr.join(read.failure.issues, "; ") : "",
    );
  });

  // A benchmark: `ALLOCO_BENCH=1` runs it. 12,000 problems compared pair by pair took 49 seconds
  // and held the node meanwhile; one pass takes well under a second.
  // oxlint-disable-next-line effecttsgo/process-env -- a plain Vitest file: the benchmark runs on request
  it.skipIf(process.env["ALLOCO_BENCH"] !== "1")(
    "checks thousands of problems in one pass, not one per pair",
    () => {
      // oxlint-disable-next-line alloco/no-wall-clock-in-tests -- a benchmark behind ALLOCO_BENCH
      const started = performance.now();
      const issues = issuesOf(emptyPorts(6000));
      // oxlint-disable-next-line alloco/no-wall-clock-in-tests -- a benchmark behind ALLOCO_BENCH
      assert.isBelow(performance.now() - started, 5000);
      assert.strictEqual(issues.length, Parser.MAX_PROBLEMS);
    },
  );

  it("names every schema problem by path, unknown keys included", () => {
    const issues = issuesOf(`
slug: Paper
name: Paper
colour: blue
runtime:
  image: x
  user: { uid: 0, gid: 1000 }
  cmd: []
  workingDir: data
limits: { cpuMillis: null }
volumes:
  - { name: data, target: /data/../x }
readiness: { doneLine: { regex: "Done" } }
install:
  - shell: { script: x, image: host }
  - bogus: {}
`);
    assert.deepStrictEqual(issues, [
      "colour: Expected no excess property",
      "slug: must be lowercase letters, digits and dashes, starting with a letter or digit",
      "runtime.user.uid: must not be root (0)",
      "runtime.cmd: must not be empty",
      "runtime.workingDir: must be an absolute, normalized path",
      "limits.cpuMillis: Expected number",
      "volumes[0].target: must be an absolute, normalized path",
      "readiness.doneLine: Expected string",
      'install[0].shell.image: Expected "installer" | "runtime"',
      "install[1]: a step has exactly one of shell, steamcmd, github_release",
    ]);
  });

  it("refuses apt-get and chown in scripts, but not words that only contain them", () => {
    const withScript = (script: string) =>
      MINDUSTRY.replace(
        /install:[\s\S]*$/u,
        `install:\n  - shell: { script: ${yamlQuoted(script)} }\n`,
      );
    assert.deepStrictEqual(issuesOf(withScript("apt-get install -y curl")), [
      "install[0].shell.script: apt-get is not supported. Use the installer image's tools. Runtime filesystems are read-only.",
    ]);
    assert.deepStrictEqual(issuesOf(withScript("sudo apt install curl")).length, 1);
    assert.deepStrictEqual(issuesOf(withScript("chown -R 1000:1000 .")), [
      "install[0].shell.script: chown is not supported. alloco sets volume ownership before installation.",
    ]);
    assert.isTrue(valid(withScript("echo my-chowner; ./apt-getter; cat chown.txt")));
  });

  it("refuses wipe paths that leave their volume, and wipe sets on undeclared volumes", () => {
    const withWipe = (entry: string) => `${MINDUSTRY}wipe:\n  - ${entry}\n`;
    for (const path of ["../etc", "/etc/passwd", "a/../../b", ".", "./world", "world/"]) {
      assert.deepStrictEqual(
        issuesOf(withWipe(`{ volume: srv, path: ${yamlQuoted(path)} }`)),
        ["wipe[0].path: must be a relative path inside the volume, without `.` or `..`"],
        path,
      );
    }
    assert.deepStrictEqual(issuesOf(withWipe("{ volume: other, path: world }")), [
      "wipe[0].volume: other is not a declared volume",
    ]);
    assert.isTrue(valid(withWipe("{ volume: srv, path: config/mods }")));
  });

  it("checks what the schema cannot: volumes, logins and console needs", () => {
    const issues = issuesOf(`
slug: broken
name: Broken
runtime: { image: x, user: { uid: 1000, gid: 1000 }, cmd: [x], workingDir: /a }
volumes:
  - { name: a, target: /a }
  - { name: a, target: /a }
ports:
  - { name: game, containerPort: 1 }
  - { name: game, containerPort: 1 }
variables:
  PASS: { secret: false }
  NEEDED: { required: true, default: x }
lifecycle: { stop: [stop] }
install:
  - steamcmd: { appId: 1, installDir: /elsewhere, login: { username: USER, password: PASS } }
  - github_release: { repo: a/b, assetPattern: x, dest: /a }
`);
    assert.deepStrictEqual(issues, [
      "volumes[1].name: a is declared twice",
      "volumes[1].target: two volumes mount at /a",
      "ports[1].name: game is declared twice",
      "ports[1].containerPort: 1/tcp is declared twice",
      "lifecycle.stop: stop commands need runtime.console: true",
      "install[0].steamcmd.installDir: must be inside a declared volume",
      "install[0].steamcmd.login.username: does not match a declared variable",
      "install[0].steamcmd.login.password: must name a secret variable",
      "install[1].github_release.dest: a downloaded file cannot replace a volume",
      "variables.NEEDED.default: a required variable cannot have a default",
    ]);
  });
});

describe("recipe-format typed variables", () => {
  const withVariables = (lines: string) => `${MINDUSTRY}variables:\n${lines}`;

  it("reads types, bounds and options, and leaves an untyped variable a string", () => {
    const recipe = parsed(
      withVariables(`  NAME: {}
  EULA: { type: boolean, required: true }
  PVP: { type: boolean, default: "false" }
  SLOTS: { type: integer, min: 1, max: 100, default: "10" }
  MODE: { type: choice, options: [survival, "$\${{x}}"], default: "$\${{x}}" }
`),
    ).recipe;
    assert.deepStrictEqual(recipe.variables, {
      NAME: { type: "string", required: false, secret: false },
      EULA: { type: "boolean", required: true, secret: false },
      PVP: { type: "boolean", default: "false", required: false, secret: false },
      SLOTS: { type: "integer", min: 1, max: 100, default: "10", required: false, secret: false },
      MODE: {
        type: "choice",
        options: ["survival", "${{x}}"],
        default: "${{x}}",
        required: false,
        secret: false,
      },
    });
  });

  it("refuses typed fields that do not decode", () => {
    assert.deepStrictEqual(
      issuesOf(
        withVariables(`  F: { type: choice, options: [] }
  L: { type: integer, min: 1.5, max: 9007199254740992 }
  M: { type: number }
`),
      ),
      [
        "variables.F.options: must list at least one option",
        "variables.L.min: Expected an integer",
        "variables.L.max: Expected an integer",
        "variables.L.max: Expected a value between -9007199254740991 and 9007199254740991",
        'variables.M.type: Expected "string" | "boolean" | "integer" | "choice"',
      ],
    );
  });

  it("refuses typed fields on the wrong type, and defaults that do not fit", () => {
    assert.deepStrictEqual(
      issuesOf(
        withVariables(`  A: { type: string, min: 1 }
  B: { type: integer, min: 5, max: 4 }
  C: { type: boolean, options: ["true"] }
  D: { type: choice }
  E: { type: choice, options: [a, a, ""] }
  G: { type: boolean, secret: true }
  H: { type: boolean, default: "yes" }
  I: { type: integer, max: 3, default: "4" }
  J: { type: integer, default: "007" }
  K: { type: choice, options: [a, b], default: A }
  N: { type: integer, default: "" }
  O: { type: boolean, default: "" }
  P: { type: choice, options: [a], default: "" }
  Q: { type: string, default: "" }
  S: { default: "" }
`),
      ),
      [
        "variables.A.min: min and max are for integer variables, not string",
        "variables.B.min: min 5 is above max 4",
        "variables.C.options: options are for choice variables, not boolean",
        "variables.D.type: a choice variable lists its options",
        "variables.E.options: an option cannot be empty",
        "variables.E.options: option a is listed twice",
        "variables.G.secret: only string variables can be secret",
        "variables.H.default: default must be true or false",
        "variables.I.default: default must be at most 3",
        "variables.J.default: default must be a whole number, such as 7 or -3",
        "variables.K.default: default must be one of: a, b",
        "variables.N.default: default cannot be empty for a typed variable; leave it out instead",
        "variables.O.default: default cannot be empty for a typed variable; leave it out instead",
        "variables.P.default: default cannot be empty for a typed variable; leave it out instead",
      ],
    );
  });

  it("checks given values against their types where it resolves them", () => {
    const recipe = parsed(
      withVariables(`  EULA: { type: boolean, required: true }
  SLOTS: { type: integer, min: 1, max: 100, default: "10" }
`),
    ).recipe;
    const resolved = StepCompiler.resolveValues(recipe, { EULA: "yes", SLOTS: "0" }, "v1");
    assert.deepStrictEqual(Result.isFailure(resolved) ? resolved.failure.issues : [], [
      "EULA must be true or false",
      "SLOTS must be between 1 and 100",
    ]);
    const empty = StepCompiler.resolveValues(recipe, { EULA: "" }, "v1");
    assert.deepStrictEqual(Result.isFailure(empty) ? empty.failure.issues : [], [
      "EULA is required",
    ]);
    assert.deepStrictEqual(values(recipe, { EULA: "true", SLOTS: "" }), {
      EULA: "true",
      SLOTS: "",
    });
  });
});

describe("recipes/StepCompiler", () => {
  it("resolves values: defaults, required, unknown, and secrets redacted", () => {
    const inherited = StepCompiler.resolveValues(paper, { toString: "x" }, "v1");
    assert.deepStrictEqual(Result.isFailure(inherited) ? inherited.failure.issues : [], [
      "toString is not a variable of paper",
      "RCON_PASSWORD is required",
    ]);
    const missing = StepCompiler.resolveValues(paper, { NOPE: "x" }, "v1");
    assert.isTrue(Result.isFailure(missing));
    if (Result.isFailure(missing)) {
      assert.deepStrictEqual(missing.failure.issues, [
        "NOPE is not a variable of paper",
        "RCON_PASSWORD is required",
      ]);
    }
    const resolved = values(paper, { RCON_PASSWORD: "hunter2" });
    assert.strictEqual(resolved["MC_VERSION"], "1.21.4");
    const secret = resolved["RCON_PASSWORD"];
    assert.isTrue(typeof secret === "object" && secret.version === "v1");
    assert.strictEqual(plain(secret), "hunter2");
    assert.isTrue(typeof secret === "object" && Redacted.isRedacted(secret.secret));
  });

  it("compiles shell steps as hardened install-step workers the worker zone accepts", () => {
    const [download, eula] = compiled(paper, "install", { RCON_PASSWORD: "pw" });
    assert.strictEqual(download?.label, '"Download Paper" (install step 1)');
    assert.strictEqual(download?.request.image, INSTALLER);
    assert.strictEqual(eula?.request.image, RUNTIME);
    const request = eula?.request;
    assert.isDefined(request);
    if (request === undefined) return;
    assert.deepStrictEqual(request.entrypoint, ["/bin/sh", "-eu", "-c"]);
    assert.match(request.command[0] ?? "", /echo eula=true > eula.txt/u);
    assert.strictEqual(request.workingDir, "/data");
    assert.deepStrictEqual(request.user, { uid: 1000, gid: 1000 });
    assert.deepStrictEqual(request.groupAdd, [5000]);
    assert.deepStrictEqual(request.mounts, [
      { type: "volume", name: "alloco.test.data", target: "/data" },
    ]);
    assert.deepStrictEqual(request.limits, {
      cpuMillis: 2000,
      memoryBytes: 2048 * 1024 * 1024,
      pidsLimit: 512,
    });
    assert.isUndefined(request.env?.["JAVA_TOOL_OPTIONS"]);
    assert.isUndefined(download?.request.env?.["JAVA_TOOL_OPTIONS"]);
    assert.strictEqual(plain(request.env?.["MC_VERSION"]), "1.21.4");

    const spec = Specs.buildWorkerCreateSpec(
      { ...request, operationId: OPERATION, stepIdx: 1, lender: StepCompiler.limitsOf(paper) },
      "inst1",
    );
    const readOnly = StepCompiler.compile(paper, "install", {
      ...inputsFor(paper, { RCON_PASSWORD: "pw" }),
      volumes: [{ name: "data", engineVolume: "alloco.test.data", readOnly: true }],
    });
    assert.deepStrictEqual(
      Result.getOrUndefined(Result.map(readOnly, (steps) => steps[0]?.request.mounts)),
      [{ type: "volume", name: "alloco.test.data", target: "/data", readOnly: true }],
    );

    assert.isTrue(Result.isSuccess(spec));
    if (Result.isSuccess(spec)) {
      assert.strictEqual(spec.success.kind, "installer");
      assert.deepStrictEqual(spec.success.network, { mode: "bridge", network: "bridge" });
      assert.deepStrictEqual(spec.success.capAdd, []);
    }
  });

  it("compiles built-in steps onto the installer image with their inputs as environment", () => {
    const valheim = parsed(VALHEIM).recipe;
    const [install] = compiled(valheim, "install", { STEAM_USER: "gaben", STEAM_PASS: "pw" });
    const env = install?.request.env ?? {};
    assert.strictEqual(install?.request.image, INSTALLER);
    assert.strictEqual(install?.label, "Step 1 (install, steamcmd)");
    assert.strictEqual(plain(env["ALLOCO_STEAM_APP"]), "896660");
    assert.strictEqual(plain(env["ALLOCO_STEAM_DIR"]), "/game");
    assert.strictEqual(plain(env["ALLOCO_STEAM_VALIDATE"]), "1");
    assert.strictEqual(plain(env["ALLOCO_STEAM_USER"]), "gaben");
    const password = env["ALLOCO_STEAM_PASSWORD"];
    assert.isTrue(typeof password === "object" && Redacted.isRedacted(password.secret));
    assert.match(install?.request.command[0] ?? "", /steamcmd\.sh" "\$@" \+quit/u);
    assert.strictEqual(install?.request.mounts.length, 2);

    const [update] = compiled(valheim, "update", { STEAM_USER: "gaben", STEAM_PASS: "pw" });
    assert.strictEqual(plain(update?.request.env?.["ALLOCO_STEAM_BETA"]), "public-test");
    assert.strictEqual(plain(update?.request.env?.["ALLOCO_STEAM_USER"]), undefined);
    assert.deepStrictEqual(
      Arr.map(compiled(valheim, "reinstall", { STEAM_USER: "", STEAM_PASS: "" }), (s) => s.label),
      ["Step 1 (reinstall, steamcmd)"],
    );

    const mindustry = parsed(MINDUSTRY).recipe;
    const [release] = compiled(mindustry, "install");
    const releaseEnv = release?.request.env ?? {};
    assert.strictEqual(release?.request.image, INSTALLER);
    assert.strictEqual(plain(releaseEnv["ALLOCO_GH_REPO"]), "Anuken/Mindustry");
    assert.strictEqual(plain(releaseEnv["ALLOCO_GH_ASSET"]), "^server-release\\.jar$");
    assert.strictEqual(plain(releaseEnv["ALLOCO_GH_TAG"]), "");
    assert.strictEqual(plain(releaseEnv["ALLOCO_GH_EXTRACT"]), "0");
  });

  it("hands each volume to the recipe's user and share group, as the one root worker", () => {
    const steps = StepCompiler.handOverSteps(
      paper,
      inputsFor(paper, { RCON_PASSWORD: "pw" }).volumes,
      INSTALLER,
    );
    assert.isTrue(Result.isSuccess(steps));
    if (Result.isFailure(steps)) return;
    const [step] = steps.success;
    assert.strictEqual(step?.label, "prepare[0] hand-over data");
    assert.deepStrictEqual(step?.request.command, ["chown", "-R", "-h", "1000:5000", "/v"]);
    assert.deepStrictEqual(step?.request.mounts, [
      { type: "volume", name: "alloco.test.data", target: "/v" },
    ]);
    if (step === undefined) return;
    const spec = Specs.buildWorkerCreateSpec(
      { ...step.request, operationId: OPERATION, stepIdx: 0 },
      "inst1",
    );
    assert.isTrue(Result.isSuccess(spec));
    if (Result.isSuccess(spec)) {
      assert.deepStrictEqual(spec.success.user, { uid: 0, gid: 0 });
      assert.deepStrictEqual(spec.success.capAdd, ["CHOWN", "DAC_READ_SEARCH"]);
      assert.deepStrictEqual(spec.success.network, { mode: "none" });
    }
  });

  it("builds the runtime container from the recipe, and refuses unmapped volumes", () => {
    const spec = StepCompiler.runtimeSpec(paper, {
      name: "alloco.test.unit",
      image: RUNTIME,
      volumes: inputsFor(paper, { RCON_PASSWORD: "pw" }).volumes,
      values: values(paper, { RCON_PASSWORD: "pw" }),
      network: { mode: "bridge", network: "bridge" },
    });
    assert.isTrue(Result.isSuccess(spec));
    if (Result.isSuccess(spec)) {
      assert.deepStrictEqual(spec.success.cmd, ["java", "-Xmx1G", "-jar", "server.jar", "nogui"]);
      assert.strictEqual(spec.success.console, true);
      assert.strictEqual(spec.success.resources.memoryBytes, 2048 * 1024 * 1024);
    }
    const unmapped = StepCompiler.compile(paper, "install", {
      ...inputsFor(paper, { RCON_PASSWORD: "x" }),
      volumes: [],
    });
    assert.isTrue(Result.isFailure(unmapped));
  });

  it("stops the runtime container with the recipe's signal, and leaves the image's otherwise", () => {
    const asked = (recipe: Recipe) =>
      StepCompiler.runtimeSpec(recipe, {
        name: "alloco.test.unit",
        image: RUNTIME,
        volumes: inputsFor(paper, { RCON_PASSWORD: "pw" }).volumes,
        values: values(paper, { RCON_PASSWORD: "pw" }),
        network: { mode: "bridge", network: "bridge" },
      });
    const signalled = asked({ ...paper, runtime: { ...paper.runtime, stopSignal: "SIGINT" } });
    if (Result.isFailure(signalled)) return assert.fail("a spec");
    assert.strictEqual(signalled.success.stopSignal, "SIGINT");
    const plain = asked(paper);
    if (Result.isFailure(plain)) return assert.fail("a spec");
    assert.isUndefined(plain.success.stopSignal);
  });

  it("runs SteamCMD again after it fails to install, never after a refused sign-in", () => {
    const [step] = compiled(parsed(VALHEIM).recipe, "install", {
      STEAM_USER: "gaben",
      STEAM_PASS: "pw",
    });
    /** Runs the step on a SteamCMD that exits with each of `codes` in turn, then 0: its exit code and calls. */
    const ranAfter = (...codes: ReadonlyArray<number>) => {
      const scratch = NodeFS.mkdtempSync(`${NodeOS.tmpdir()}/alloco-steamcmd-`);
      try {
        const calls = `${scratch}/calls`;
        NodeFS.mkdirSync(`${scratch}/steamcmd`);
        NodeFS.writeFileSync(
          `${scratch}/steamcmd/steamcmd.sh`,
          `#!/bin/sh\necho "$*" >> "${calls}"\ncase "$(wc -l < "${calls}")" in\n${codes
            .map((code, index) => `  ${index + 1}) exit ${code} ;;\n`)
            .join("")}esac\n`,
          { mode: FileMode.of({ owner: { r: true, w: true, x: true } }) },
        );
        const ran = NodeChildProcess.spawnSync(
          "sh",
          ["-eu", "-c", step?.request.command[0] ?? ""],
          {
            env: {
              // oxlint-disable-next-line effecttsgo/process-env -- the shell finds mkdir where this host keeps it
              PATH: NodeProcess.env["PATH"],
              ALLOCO_SCRATCH: scratch,
              ALLOCO_STEAM_DIR: `${scratch}/game`,
              ALLOCO_STEAM_APP: "896660",
              ALLOCO_STEAM_BETA: "",
              ALLOCO_STEAM_VALIDATE: "0",
              ALLOCO_STEAM_USER: "gaben",
              ALLOCO_STEAM_PASSWORD: "pw",
            },
            encoding: "utf8",
          },
        );
        return { code: ran.status, calls: NodeFS.readFileSync(calls, "utf8").trim().split("\n") };
      } finally {
        NodeFS.rmSync(scratch, { recursive: true, force: true });
      }
    };
    // "Missing configuration", or a SteamCMD that stopped while updating itself.
    const failed = ranAfter(8);
    assert.strictEqual(failed.code, 0);
    assert.lengthOf(failed.calls, 2);
    assert.match(failed.calls[1] ?? "", /\+login gaben pw \+app_update 896660 \+quit$/u);
    // Up to three runs: a third that installs ends it well, a third that fails ends it there.
    const third = ranAfter(8, 8);
    assert.strictEqual(third.code, 0);
    assert.lengthOf(third.calls, 3);
    const gaveUp = ranAfter(8, 8, 8);
    assert.strictEqual(gaveUp.code, 8);
    assert.lengthOf(gaveUp.calls, 3);
    // A wrong password is not tried again.
    const refused = ranAfter(5);
    assert.strictEqual(refused.code, 5);
    assert.lengthOf(refused.calls, 1);
  });

  it("runs the container with the recipe's fixed values over its variables", () => {
    // A server's own HOME, which the recipe does not declare, loses to its fixed one.
    const fixed = { ...paper, runtime: { ...paper.runtime, env: { HOME: "/data" } } };
    const spec = StepCompiler.runtimeSpec(fixed, {
      name: "alloco.test.unit",
      image: RUNTIME,
      volumes: inputsFor(paper, { RCON_PASSWORD: "pw" }).volumes,
      values: { ...values(paper, { RCON_PASSWORD: "pw" }), HOME: "/root", LANG: "C" },
      network: { mode: "bridge", network: "bridge" },
    });
    if (Result.isFailure(spec)) return assert.fail("a spec");
    assert.strictEqual(spec.success.env?.["HOME"], "/data");
    assert.strictEqual(spec.success.env?.["LANG"], "C");
    assert.isDefined(spec.success.env?.["RCON_PASSWORD"]);
  });

  it("leaves IPv6 alone in a recipe it tests, on Docker's default bridge", () => {
    // That bridge is not alloco's to inspect, and on a kernel without IPv6 the sysctl that turns it
    // off does not exist: the server would not start. Nothing is published, so nothing needs it.
    // The server listens on IPv4, which the bridge always has.
    const cmd = ["server", "-ip", "{{ALLOCO_BIND_ADDRESS}}", "{{ALLOCO_SERVER}}"];
    const spec = StepCompiler.runtimeSpec(
      { ...paper, runtime: { ...paper.runtime, ipv4Only: true, cmd } },
      {
        name: "alloco.test.unit",
        image: RUNTIME,
        volumes: inputsFor(paper, { RCON_PASSWORD: "pw" }).volumes,
        values: values(paper, { RCON_PASSWORD: "pw" }),
        network: { mode: "bridge", network: "bridge" },
      },
    );
    if (Result.isFailure(spec)) return assert.fail("a spec");
    assert.notProperty(spec.success, "ipv4Only");
    assert.deepStrictEqual(
      spec.success.cmd,
      ["server", "-ip", "0.0.0.0", "{{ALLOCO_SERVER}}"],
      "the bind address is the one name a command takes",
    );
  });
});

const IMAGE = "eclipse-temurin@sha256:2";

/** Exits each worker the runner starts with the next code, 0 once they run out. */
const exitWorkers = (starts: Queue.Queue<ContainerId>, codes: ReadonlyArray<number>) =>
  Effect.forkScoped(
    Effect.forEach(
      Arr.makeBy(8, (n) => codes[n] ?? 0),
      (code) =>
        Effect.flatMap(Queue.take(starts), (id) =>
          Effect.flatMap(FakeEngine.FakeEngineControl, (control) =>
            control.exit(id, { exitCode: code }),
          ),
        ),
      { concurrency: 1 },
    ),
  );

const workerEnv = Effect.fn("workerEnv")(function* () {
  const starts = yield* Queue.unbounded<ContainerId>();
  const context = yield* Layer.build(TestWorker.layer(starts));
  yield* Effect.provideContext(TestWorker.engineVolume("alloco.test.data", OPERATION), context);
  return { starts, context };
});

describe("recipes/RecipeRunner steps", () => {
  it.effect("runs every step in order as one worker each, removing each container", () =>
    Effect.gen(function* () {
      const { starts, context } = yield* workerEnv();
      yield* Effect.provideContext(
        Effect.gen(function* () {
          const control = yield* FakeEngine.FakeEngineControl;
          yield* control.addImage(INSTALLER);
          yield* control.addImage(RUNTIME);
          yield* exitWorkers(starts, [0, 0]);
          const runner = yield* WorkerRunner;
          const port = RecipeRunner.workerPort(runner, OPERATION, {
            lender: StepCompiler.limitsOf(paper),
          });
          const seen: Array<string> = [];
          const reports = yield* RecipeRunner.runSteps(
            port,
            compiled(paper, "install", { RCON_PASSWORD: "pw" }),
            (report) => Effect.sync(() => seen.push(report.label)),
          );
          assert.deepStrictEqual(seen, [
            '"Download Paper" (install step 1)',
            '"Accept EULA" (install step 2)',
          ]);
          assert.deepStrictEqual(
            Arr.map(reports, (report) => report.exitCode),
            [0, 0],
          );
          const created = yield* control.created;
          assert.deepStrictEqual(
            Arr.map(created, (resolved) => [resolved.name, resolved.resolved.image]),
            [
              [`alloco.test.${OPERATION}.0`, INSTALLER],
              [`alloco.test.${OPERATION}.1`, RUNTIME],
            ],
          );
          const engine = yield* Engine;
          const left = yield* engine.listContainers();
          assert.deepStrictEqual(left, []);
        }),
        context,
      );
    }),
  );

  it.effect("stops at the first failing step and names it", () =>
    Effect.gen(function* () {
      const { starts, context } = yield* workerEnv();
      yield* Effect.provideContext(
        Effect.gen(function* () {
          const control = yield* FakeEngine.FakeEngineControl;
          yield* control.addImage(INSTALLER);
          yield* control.addImage(RUNTIME);
          yield* exitWorkers(starts, [7]);
          const runner = yield* WorkerRunner;
          const failure = yield* Effect.flip(
            RecipeRunner.runSteps(
              RecipeRunner.workerPort(runner, OPERATION),
              compiled(paper, "install", { RCON_PASSWORD: "pw" }),
            ),
          );
          assert.strictEqual(failure.step, '"Download Paper" (install step 1)');
          assert.strictEqual(failure.reason, "exit code 7");
          assert.strictEqual((yield* control.created).length, 1);
        }),
        context,
      );
    }),
  );
});

const tempDir = Effect.flatMap(FileSystem.FileSystem, (fs) =>
  fs.makeTempDirectoryScoped({ prefix: "alloco-recipe-" }),
);

/** A broker over a fresh FakeEngine, with one running server container attached. */
const withServer = Effect.fn("withServer")(function* <A, E, R>(
  test: (id: ContainerId) => Effect.Effect<A, E, R>,
) {
  const dir = yield* tempDir;
  const engine = yield* Layer.build(FakeEngine.layer());
  const broker = yield* Layer.build(
    ConsoleBroker.layer({ consoleDir: dir }).pipe(Layer.provide(Layer.succeedContext(engine))),
  );
  const context = Context.merge(engine, broker);
  return yield* Effect.provideContext(
    Effect.gen(function* () {
      const control = yield* FakeEngine.FakeEngineControl;
      const docker = yield* Engine;
      yield* control.addImage(IMAGE);
      const id = yield* docker.createContainer({
        name: "server",
        kind: "server",
        image: IMAGE,
        user: { uid: Ownership.containerUid(1000), gid: Ownership.containerGid(1000) },
        resources: { cpuMillis: 1000, memoryBytes: 1024 * 1024 * 1024 },
        network: { mode: "none" },
        console: true,
      });
      yield* docker.startContainer(id);
      const consoles = yield* ConsoleBroker.ConsoleBroker;
      yield* consoles.attach(UNIT, id, 1);
      return yield* test(id);
    }),
    context,
  );
});

const say = (id: ContainerId, text: string) =>
  Effect.flatMap(FakeEngine.FakeEngineControl, (control) =>
    control.writeOutput(id, { stream: "stdout", chunk: new TextEncoder().encode(`${text}\n`) }),
  );

const stdin = (id: ContainerId) =>
  Effect.flatMap(FakeEngine.FakeEngineControl, (control) =>
    Effect.map(
      control.stdinOf(id),
      Arr.map((bytes) => new TextDecoder().decode(bytes)),
    ),
  );

layer(BunFileSystem.layer, { buildPerTest: true })("recipes/RecipeRunner console", (it) => {
  it.effect(
    "saves, waits for the done line after the command, then sends stop lines in order",
    () =>
      withServer((id) =>
        Effect.gen(function* () {
          const broker = yield* ConsoleBroker.ConsoleBroker;
          yield* say(id, "Saved the game");
          const saving = yield* Effect.forkChild(
            RecipeRunner.saveAndStop(broker, UNIT, {
              ...paper.lifecycle,
              stop: ["say bye", "stop"],
            }),
          );
          const live = yield* broker.subscribe(UNIT);
          yield* live.pipe(
            Stream.filter((line) => line.stream === "stdin"),
            Stream.take(1),
            Stream.runDrain,
          );
          yield* say(id, "Saving the game (this may take a moment!)");
          yield* say(id, "Saved the game");
          const outcome = yield* Fiber.join(saving);
          assert.deepStrictEqual(outcome, { saved: true });
          const sent = yield* stdin(id);
          assert.deepStrictEqual(sent, ["save-all flush\n", "say bye\n", "stop\n"]);
        }),
      ),
  );

  it.effect("reports an unconfirmed save after sending the stop line", () =>
    withServer((id) =>
      Effect.gen(function* () {
        const broker = yield* ConsoleBroker.ConsoleBroker;
        const live = yield* broker.subscribe(UNIT);
        const saving = yield* Effect.forkChild(
          RecipeRunner.saveAndStop(broker, UNIT, paper.lifecycle).pipe(Effect.flip),
        );
        yield* live.pipe(Stream.take(1), Stream.runDrain);
        yield* Effect.replicateEffect(Effect.yieldNow, 16);
        yield* TestClock.adjust("60 seconds");
        const failure = yield* Fiber.join(saving);
        assert.strictEqual(failure._tag, "RecipeSaveFailed");
        const sent = yield* stdin(id);
        assert.deepStrictEqual(sent, ["save-all flush\n", "stop\n"]);
      }),
    ),
  );

  it.effect("a late line can belong to a person's save in the same run", () =>
    withServer((id) =>
      Effect.gen(function* () {
        const broker = yield* ConsoleBroker.ConsoleBroker;
        yield* broker.write(UNIT, "save-all flush");
        const live = yield* broker.subscribe(UNIT);
        const saving = yield* Effect.forkChild(
          RecipeRunner.saveAndStop(broker, UNIT, paper.lifecycle).pipe(Effect.result),
        );
        yield* live.pipe(Stream.take(1), Stream.runDrain);
        yield* say(id, "Saved the game");
        const outcome = yield* Fiber.join(saving);
        if (Result.isSuccess(outcome)) return assert.fail("the line is ambiguous");
        assert.strictEqual(outcome.failure._tag, "RecipeSaveFailed");
        assert.include(outcome.failure.message, "earlier save");
        const sent = yield* stdin(id);
        assert.deepStrictEqual(sent, ["save-all flush\n", "save-all flush\n", "stop\n"]);
      }),
    ),
  );

  it.effect("is ready on the done line, never on lines from before the start", () =>
    withServer((id) =>
      Effect.gen(function* () {
        const broker = yield* ConsoleBroker.ConsoleBroker;
        const engine = yield* Engine;
        yield* say(id, "Done (9.9s)! For help, type help");
        const before = (yield* broker.readAfter(UNIT, 0)).lastSeq;
        const waiting = yield* Effect.forkChild(
          RecipeRunner.awaitReadiness(broker, UNIT, paper.readiness, {
            afterSeq: before,
            exited: Effect.map(engine.waitContainer(id), (exit) => exit.exitCode),
          }),
        );
        yield* say(id, "Done (1.5s)! For help, type help");
        const line = yield* Fiber.join(waiting);
        assert.isTrue(Option.isSome(line) && line.value.seq > before);
        const none = yield* RecipeRunner.awaitReadiness(broker, UNIT, { timeoutMs: 1 });
        assert.isTrue(Option.isNone(none));
      }),
    ),
  );

  it.effect("is not ready when the server exits first", () =>
    withServer((id) =>
      Effect.gen(function* () {
        const broker = yield* ConsoleBroker.ConsoleBroker;
        const engine = yield* Engine;
        const control = yield* FakeEngine.FakeEngineControl;
        const waiting = yield* Effect.forkChild(
          RecipeRunner.awaitReadiness(broker, UNIT, paper.readiness, {
            exited: Effect.map(engine.waitContainer(id), (exit) => exit.exitCode),
          }).pipe(Effect.flip),
        );
        yield* control.exit(id, { exitCode: 1 });
        const failure = yield* Fiber.join(waiting);
        assert.strictEqual(failure.reason, "exited with code 1 before ready");
      }),
    ),
  );
});

describe("recipes/RecipeRunner wipe", () => {
  it.effect("removes exactly the declared paths and refuses symlinks on the way", () =>
    Effect.gen(function* () {
      const context = yield* Layer.build(FakeHost.layer);
      yield* Effect.provideContext(
        Effect.gen(function* () {
          const host = yield* Host;
          const control = yield* FakeHost.FakeHostControl;
          const root = "/srv/alloco/volumes/vol1.1";
          yield* control.addDirectory(root);
          yield* control.addDirectory(`${root}/libraries`);
          yield* control.addFile(`${root}/libraries/a.jar`);
          yield* control.addFile(`${root}/paper.jar`);
          yield* control.addDirectory(`${root}/world`);
          yield* control.addFile(`${root}/world/level.dat`);
          const volumes = [{ name: "data", root }];

          const reports = yield* RecipeRunner.cleanWipeSet(host, volumes, [
            ...paper.wipe,
            { volume: "data", path: "cache" },
          ]);
          assert.deepStrictEqual(
            Arr.map(reports, (report) => [report.path, report.outcome]),
            [
              ["libraries", "removed"],
              ["paper.jar", "removed"],
              ["cache", "missing"],
            ],
          );
          const kept = yield* Effect.forEach(
            ["libraries/a.jar", "paper.jar", "world/level.dat"],
            (path) => Effect.map(control.entry(`${root}/${path}`), (entry) => entry !== undefined),
            { concurrency: 1 },
          );
          assert.deepStrictEqual(kept, [false, false, true]);

          yield* control.addSymlink(`${root}/plugins`, "/etc");
          const symlink = yield* Effect.flip(
            RecipeRunner.cleanWipeSet(host, volumes, [{ volume: "data", path: "plugins/x" }]),
          );
          assert.strictEqual(symlink.reason, "a symlink is on the way");
          const leaf = yield* Effect.flip(
            RecipeRunner.cleanWipeSet(host, volumes, [{ volume: "data", path: "plugins" }]),
          );
          assert.strictEqual(leaf.reason, "a symlink is on the way");
          const escape = yield* Effect.flip(
            RecipeRunner.cleanWipeSet(host, volumes, [{ volume: "data", path: "../vol2.1" }]),
          );
          assert.strictEqual(escape.reason, "not a path inside the volume");
          const undeclared = yield* Effect.flip(
            RecipeRunner.cleanWipeSet(host, volumes, [{ volume: "other", path: "x" }]),
          );
          assert.strictEqual(undeclared.reason, "not a declared volume");
          const readOnly = yield* Effect.flip(
            RecipeRunner.cleanWipeSet(host, [{ name: "data", root, readOnly: true }], paper.wipe),
          );
          assert.strictEqual(readOnly.reason, "mounted read-only");
          const world = yield* control.entry(`${root}/world`);
          assert.isDefined(world);
        }),
        context,
      );
    }),
  );
});

layer(Layer.mergeAll(BunFileSystem.layer, BunPath.layer), { buildPerTest: true })(
  "recipes/RecipeRunner live wipe",
  (it) => {
    it.effect("never follows a swapped-in ancestor symlink out of the volume", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const hostContext = yield* Layer.build(hostLayer());
        const host = Context.get(hostContext, Host);
        const root = yield* tempDir;
        const outside = yield* tempDir;
        yield* fs.makeDirectory(`${outside}/mods`);
        yield* fs.writeFileString(`${outside}/mods/keep.jar`, "outside");
        yield* fs.makeDirectory(`${root}/config/mods`, { recursive: true });
        yield* fs.writeFileString(`${root}/config/mods/old.jar`, "x");
        const volumes = [{ name: "data", root }];
        const wipe = [{ volume: "data", path: "config/mods" }];

        const first = yield* RecipeRunner.cleanWipeSet(host, volumes, wipe);
        assert.deepStrictEqual(
          Arr.map(first, (report) => report.outcome),
          ["removed"],
        );

        yield* fs.remove(`${root}/config`, { recursive: true });
        yield* fs.symlink(outside, `${root}/config`);
        const swapped = yield* Effect.flip(RecipeRunner.cleanWipeSet(host, volumes, wipe));
        assert.strictEqual(swapped.reason, "a symlink is on the way");
        const kept = yield* fs.readFileString(`${outside}/mods/keep.jar`);
        assert.strictEqual(kept, "outside");
      }),
    );
  },
);
