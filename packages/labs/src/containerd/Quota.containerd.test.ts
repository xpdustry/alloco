/**
 * Volume caps against the live kernel. On XFS mounted with project quotas (a loop device the lab
 * makes; skipped without `xfsprogs`) a server writing past its volume's cap is stopped by
 * the kernel at the cap, cannot move its files out of the quota project, keeps serving, and the
 * usage alloco shows is the kernel's to the block and `du`'s within one. Where the volumes
 * directory has no project quotas, Node Health says so, nothing stops the write, the usage says
 * it was walked, and alloco stops the server over its cap and refuses to start it again.
 */
import { Ids, Runtime } from "@alloco/contract";
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import { Host } from "@alloco/runtime/host/Host.ts";
import { as } from "@alloco/server/api/TestHttp.ts";
import { Volumes } from "@alloco/server/storage/VolumeService.ts";
import { ReadDb } from "@alloco/server/store/ReadDb.ts";
import * as TestStore from "@alloco/server/store/TestStore.ts";
import { NodeProbe } from "@alloco/server/system/NodeProbe.ts";
import * as LostVolumes from "@alloco/server/units/LostVolumes.ts";
import { DISK_LIMIT_CAUSE } from "@alloco/server/units/reconciler/Causes.ts";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";

import type * as TestNode from "#TestNode.ts";

import * as Lab from "./Lab.ts";
import { xfsProject, xfsWithProjectQuotas } from "./Xfs.ts";

const MiB = 1024 * 1024;
/** What `TestNode.volumeIn` gives the scene's volume. */
const CAP_BYTES = 64 * MiB;
/** XFS's block, and ext4's: the most `du` and a quota may differ by. */
const BLOCK_BYTES = 4096;

class NotYet extends Schema.TaggedError<NotYet>()("NotYet", { detail: Schema.String }) {}

const checkOf = Effect.fn("checkOf")(function* (id: string) {
  const report = yield* Effect.flatMap(NodeProbe, (probe) => probe.runSystem);
  const found = Arr.findFirst(report.checks, (check) => check.id === id);
  if (Option.isNone(found)) return yield* Effect.die(`Node Health has no ${id} check`);
  return found.value;
});

const usageOf = (scene: TestNode.Node, volumeId: Ids.VolumeId) =>
  scene.send(`/v1/volumes/${volumeId}/usage`, { cookie: scene.cookie }).pipe(
    Effect.flatMap((sent) => as(Runtime.VolumeUsageSnapshot)(sent.json)),
    Effect.map((snapshot) => snapshot.usage),
  );

/** `filled <path> <bytes> <outcome>`: what the server wrote, and how its writing ended. */
const filled = Effect.fn("filled")(function* (unitId: Ids.UnitId, path: string, bytes: number) {
  const said = yield* Lab.ask(unitId, `fill ${path} ${bytes}`, `filled ${path} `);
  const [, , written = "", outcome = ""] = Str.split(Str.trim(said), " ");
  return { written: Number(written), outcome };
});

const escapesNow = Effect.gen(function* () {
  const { reapplyQuota } = yield* Volumes;
  const engine = yield* Engine;
  const host = yield* Host;
  const readDb = yield* ReadDb;
  const found = yield* LostVolumes.findEscaped(engine, host, readDb, reapplyQuota);
  return Arr.map(found, ({ reason, repair = "false" }) => ({ reason, repair }));
});

/** What the directory takes on disk, as `du` counts it: whole blocks. */
const du = (directory: string) =>
  Effect.map(Lab.host("du", ["-s", "-B1", directory]), (said) =>
    Number(Str.split(said, "\t")[0] ?? "NaN"),
  );

layer(Lab.platform, { excludeTestServices: true })("Lab: volume caps", (it) => {
  it.effect("XFS project quotas stop a server at its cap, truthfully reported", (ctx) =>
    Effect.gen(function* () {
      const root = yield* xfsWithProjectQuotas(ctx);
      const store = yield* TestStore.dataDir;
      yield* Lab.live(
        () =>
          Effect.gen(function* () {
            const quotas = yield* checkOf("project-quotas");
            assert.strictEqual(quotas.status, "pass", quotas.found);
            const scene = yield* Lab.setUp("/etc/eula.txt");
            const allocation = yield* Lab.allocationOf(scene);
            assert.strictEqual(allocation.preparation.quota, "hard");
            const project = allocation.quotaProjectId;
            assert.isNotNull(project);
            if (project === null) return;
            const kernel = yield* xfsProject(root, project);
            assert.strictEqual(kernel.hardBytes, CAP_BYTES, "the kernel holds alloco's cap");

            const filler = yield* Lab.probeServer(scene, {
              name: "filler",
              volumeId: scene.volume.id,
            });
            const other = yield* Lab.probeServer(scene, { name: "other" });
            const [run] = yield* Lab.runsOf(scene, filler.unitId);
            assert.isDefined(run);

            const wrote = yield* filled(filler.unitId, "/data/fill", 2 * CAP_BYTES);
            yield* Effect.logInfo("the server's write past its cap", wrote);
            // XFS reports a full project quota as a full filesystem.
            assert.include(["ENOSPC", "EDQUOT"], wrote.outcome, "the kernel refused the write");
            assert.isAtMost(wrote.written, CAP_BYTES, "not a byte past the cap");

            const usage = yield* usageOf(scene, scene.volume.id);
            const onDisk = yield* du(allocation.directory);
            const after = yield* xfsProject(root, project);
            yield* Effect.logInfo("usage at the cap", { usage, du: onDisk, kernel: after });
            assert.strictEqual(usage.source, "quota");
            assert.strictEqual(usage.capBytes, CAP_BYTES);
            assert.strictEqual(usage.bytesUsed, after.usedBytes, "alloco shows the kernel's count");
            assert.isAtMost(usage.bytesUsed, CAP_BYTES);
            assert.isAtLeast(usage.bytesUsed, CAP_BYTES - BLOCK_BYTES, "full: stopped at the cap");
            assert.isAtMost(Math.abs(usage.bytesUsed - onDisk), BLOCK_BYTES, "du within a block");

            const escaped = yield* Lab.ask(filler.unitId, "setproj /data/fill", "setproj ");
            assert.strictEqual(escaped, "setproj EPERM", "a file cannot leave its quota project");

            yield* Lab.ask(filler.unitId, "ping", "pong filler");
            const unit = yield* Lab.unitNow(scene, filler.unitId);
            assert.strictEqual(unit.observedState, "running", "a full volume stops no server");
            const runs = yield* Lab.runsOf(scene, filler.unitId);
            assert.deepStrictEqual(
              Arr.map(runs, (each) => [each.id, each.exitedAt]),
              [[run.id, null]],
            );
            const elsewhere = yield* filled(other.unitId, "/data/room", MiB);
            assert.deepStrictEqual(
              elsewhere,
              { written: MiB, outcome: "ok" },
              "other volumes write",
            );

            yield* Lab.ask(filler.unitId, "rm /data/fill", "removed /data/fill");
            const again = yield* filled(filler.unitId, "/data/again", MiB);
            assert.deepStrictEqual(again, { written: MiB, outcome: "ok" }, "room again once freed");
            const freed = yield* usageOf(scene, scene.volume.id);
            assert.isBelow(freed.bytesUsed, 2 * MiB);

            const intact = yield* escapesNow;
            assert.deepStrictEqual(intact, [], "every file counts toward the cap");
            const restored = `${allocation.directory}/restored`;
            yield* Lab.host("mkdir", [restored]);
            yield* Lab.host("chattr", ["-P", "-p", "0", restored]);
            const [escape] = yield* escapesNow;
            assert.isDefined(escape);
            assert.strictEqual(escape.reason, `${restored} is not in quota project ${project}.`);
            yield* Lab.host("sh", ["-c", escape.repair]);
            const repaired = yield* escapesNow;
            assert.deepStrictEqual(repaired, [], "the repair it names works");
            yield* Lab.noLockOrderViolations;
          }),
        { root, store },
      );
    }),
  );

  it.effect("without project quotas, says so and enforces the cap only by stopping", (ctx) =>
    Lab.live(
      () =>
        Effect.gen(function* () {
          const quotas = yield* checkOf("project-quotas");
          if (quotas.status === "pass") {
            return yield* Effect.sync(() =>
              ctx.skip(`ALLOCO_LAB_DIR has project quotas here (${quotas.found})`),
            );
          }
          assert.strictEqual(quotas.status, "degraded");
          assert.include(quotas.found, "not mounted with project quotas");
          assert.include(quotas.effect, "Alloco measures disk use instead");
          assert.isNotNull(quotas.fix);

          const scene = yield* Lab.setUp("/etc/eula.txt");
          const allocation = yield* Lab.allocationOf(scene);
          assert.strictEqual(allocation.preparation.quota, "soft", "nothing claims a hard cap");
          const filler = yield* Lab.probeServer(scene, {
            name: "filler",
            volumeId: scene.volume.id,
          });
          const past = CAP_BYTES + 16 * MiB;
          const wrote = yield* filled(filler.unitId, "/data/fill", past);
          assert.deepStrictEqual(
            wrote,
            { written: past, outcome: "ok" },
            "no kernel stops the write",
          );

          const usage = yield* Lab.eventually(
            Effect.gen(function* () {
              const found = yield* usageOf(scene, scene.volume.id);
              if (found.bytesUsed <= CAP_BYTES) {
                return yield* NotYet.make({ detail: `${found.bytesUsed} by ${found.source}` });
              }
              return found;
            }),
            { within: "90 seconds", every: "1 second" },
          );
          assert.strictEqual(usage.source, "walk", "measured by walking, and said so");

          const stopped = yield* Lab.eventually(
            Effect.gen(function* () {
              const unit = yield* Lab.unitNow(scene, filler.unitId);
              if (unit.observedState !== "stopped") {
                return yield* NotYet.make({ detail: `${unit.observedState}` });
              }
              return unit;
            }),
            { within: "120 seconds", every: "1 second" },
          );
          assert.strictEqual(stopped.runtime.cause, DISK_LIMIT_CAUSE);
          const refused = yield* scene.send(`/v1/units/${filler.unitId}/actions/start`, {
            method: "POST",
            cookie: scene.cookie,
          });
          assert.strictEqual(refused.status, 409);
          const problem = yield* as(Schema.Struct({ code: Schema.String }))(refused.json);
          assert.strictEqual(problem.code, "disk_limit_exceeded");
          yield* Lab.noLockOrderViolations;
        }),
      undefined,
      { diskUsageMaxAgeMs: 2_000 },
    ),
  );
});
