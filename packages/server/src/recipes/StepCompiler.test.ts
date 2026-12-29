import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodeProcess from "node:process";

import { FileMode, Ids } from "@alloco/contract";
import * as Specs from "@alloco/runtime/worker/WorkerSpecs.ts";
import { assert, describe, it } from "@effect/vitest";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";

import * as Parser from "./format/Parser.ts";
import * as StepCompiler from "./StepCompiler.ts";

const recipe = Result.getOrThrow(
  Parser.parse(`
slug: valheim
name: Valheim
runtime: { image: debian, user: { uid: 1000, gid: 1000 } }
volumes:
  - { name: game, target: /game, shareGroup: { name: steam, gid: 5000 } }
  - { name: worlds, target: /game/worlds }
variables:
  STEAM_USER: {}
  STEAM_PASS: { required: true, secret: true }
  SLOTS: { type: integer, max: 100, default: "10" }
install:
  - steamcmd: { appId: 896660, installDir: /game, login: { username: STEAM_USER, password: STEAM_PASS } }
  - name: Accept
    shell: { image: runtime, script: echo eula=true > eula.txt }
  - github_release: { repo: a/b, assetPattern: '\\.jar$', dest: /game/server.jar }
`),
);

const password = { secret: Redacted.make("hunter2"), version: "scv_1" };
const values = Result.getOrThrow(
  StepCompiler.resolveValues(recipe, { STEAM_USER: "gaben", STEAM_PASS: password }),
);

const volumeOf = (engineVolume: string, target: string, readOnly = false) => ({
  volumeId: Ids.VolumeId.make("vol_01jz0000000000000000000000"),
  engineVolume,
  target,
  readOnly,
});

const compiled = (index: number) =>
  Result.getOrThrow(
    StepCompiler.compile(recipe, "install", index, {
      images: { installer: "installer@sha256:1", runtime: "debian@sha256:2" },
      volumes: [volumeOf("worlds", "/game/worlds", true), volumeOf("game", "/game")],
      values,
      network: { mode: "bridge", network: "bridge" },
      limits: { cpuMillis: 1000, memoryBytes: 1024 ** 3, pidsLimit: 512 },
      unit: Ids.UnitId.make("unt_01jz0000000000000000000000"),
    }),
  );

describe("recipes/StepCompiler", () => {
  it("fills in defaults, and keeps a given secret one where the recipe calls it plain", () => {
    assert.deepStrictEqual(values, { STEAM_USER: "gaben", STEAM_PASS: password, SLOTS: "10" });
    const sealed = Result.getOrThrow(
      StepCompiler.resolveValues(recipe, { STEAM_USER: password, STEAM_PASS: "typed" }),
    );
    assert.strictEqual(sealed["STEAM_USER"], password);
    const typed = sealed["STEAM_PASS"];
    assert.isTrue(typeof typed === "object" && Redacted.isRedacted(typed.secret));
  });

  it("refuses unknown, missing and unfit values together", () => {
    const refused = StepCompiler.resolveValues(recipe, { toString: "x", SLOTS: "200" });
    assert.strictEqual(
      Result.isFailure(refused) ? refused.failure.message : "",
      "invalid install values: toString is not a variable of valheim; STEAM_PASS is required; SLOTS must be at most 100",
    );
  });

  it("runs a step as the recipe's user, in its volumes, in a worker without rights", () => {
    const { label, request } = compiled(1);
    assert.strictEqual(label, '"Accept" (install step 2)');
    assert.containSubset(request, {
      image: "debian@sha256:2",
      workingDir: "/game",
      user: { uid: 1000, gid: 1000 },
      groupAdd: [5000],
    });
    assert.containSubset(request.mounts, [
      { name: "game", target: "/game", readOnly: false },
      { name: "worlds", target: "/game/worlds", readOnly: true },
    ]);
    const operationId = Ids.OperationId.make("op_01jz0000000000000000000000");
    const spec = Specs.buildWorkerCreateSpec({ ...request, operationId, stepIdx: 1 }, "inst1");
    assert.containSubset(Result.getOrThrow(spec), { kind: "installer", capAdd: [] });
  });

  it("hands the built-in steps their inputs, on the installer image", () => {
    const steam = compiled(0);
    assert.strictEqual(steam.label, "Step 1 (install, steamcmd)");
    assert.strictEqual(steam.request.image, "installer@sha256:1");
    assert.deepInclude(steam.request.env, {
      ALLOCO_STEAM_APP: "896660",
      ALLOCO_STEAM_DIR: "/game",
      ALLOCO_STEAM_USER: "gaben",
      ALLOCO_STEAM_PASSWORD: password,
    });
    assert.deepInclude(compiled(2).request.env, {
      ALLOCO_GH_REPO: "a/b",
      ALLOCO_GH_ASSET: "\\.jar$",
      ALLOCO_GH_DEST: "/game/server.jar",
      ALLOCO_GH_EXTRACT: "0",
    });
  });

  it.each([
    { why: "after it stopped while updating itself", exits: [8], code: 0, calls: 2 },
    { why: "three times at most", exits: [8, 8, 8], code: 8, calls: 3 },
    { why: "never after a refused sign-in", exits: [5], code: 5, calls: 1 },
  ])("runs SteamCMD again $why", ({ exits, code, calls }) => {
    const scratch = NodeFS.mkdtempSync(`${NodeOS.tmpdir()}/alloco-steamcmd-`);
    try {
      const log = `${scratch}/calls`;
      const cases = exits.map((exit, index) => `${index + 1}) exit ${exit} ;;`).join("\n");
      NodeFS.mkdirSync(`${scratch}/steamcmd`);
      NodeFS.writeFileSync(
        `${scratch}/steamcmd/steamcmd.sh`,
        `#!/bin/sh\necho "$*" >> "${log}"\ncase "$(wc -l < "${log}")" in\n${cases}\nesac\n`,
        { mode: FileMode.of({ owner: { r: true, w: true, x: true } }) },
      );
      const [script = ""] = compiled(0).request.command;
      const ran = NodeChildProcess.spawnSync("sh", ["-eu", "-c", script], {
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
      });
      const lines = NodeFS.readFileSync(log, "utf8").trim().split("\n");
      assert.deepStrictEqual([ran.status, lines.length], [code, calls]);
      assert.match(lines.at(-1) ?? "", /\+login gaben pw \+app_update 896660 \+quit$/u);
    } finally {
      NodeFS.rmSync(scratch, { recursive: true, force: true });
    }
  });
});
