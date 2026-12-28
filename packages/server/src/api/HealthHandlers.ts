import { Api, Bytes, type NodeStatus, NotReady, VERSION } from "@alloco/contract";
import * as Spans from "@alloco/core/fibers/Spans.ts";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { HttpEffect, HttpServerResponse } from "effect/http";
import { HttpApiBuilder } from "effect/http-api";
import * as Option from "effect/Option";

import { DiskRoom } from "#storage/DiskRoom.ts";
import { NodeBuild } from "#system/NodeBuild.ts";
import * as NodeHealth from "#system/NodeHealth.ts";
import * as Readiness from "#units/UnitReadinessTracker.ts";

import { asCaller } from "./HandlerContext.ts";
import { problems } from "./ProblemMap.ts";

/**
 * The doubling step at or below what is left of `capacity`: `first`, twice it, four times it and
 * so on, or 0 below `first`. A caller reads about how much room there is, never an amount exact
 * enough to tell what another organisation just started or stopped.
 */
const left = (first: number, capacity: number, committed: number) => {
  const free = capacity - committed;
  if (free < first) return 0;
  let step = first;
  while (step * 2 <= free) step *= 2;
  return step;
};

const FIRST_STEP = { cpuMillis: 250, memoryMiB: 256, diskMiB: 1024 };

/**
 * `live` reports process liveness; `ready` probes all dependencies on every request;
 * `nodeStatus` reduces the same probes to what a member of the node may know.
 */
export const layer = HttpApiBuilder.group(Api, "health", (handlers) =>
  Effect.gen(function* () {
    const { buildId } = yield* NodeBuild;
    const readyId = yield* Config.option(Config.NonEmptyString("ALLOCO_READY_ID")).pipe(
      Effect.orDie,
    );
    const context = yield* Spans.services<Effect.Services<typeof Readiness.check>>();
    const healthServices =
      yield* Spans.services<Effect.Services<ReturnType<typeof NodeHealth.summary>>>();
    const diskRoom = yield* DiskRoom;
    const readiness = Readiness.check.pipe(Effect.provideContext(context));
    const capacity = Readiness.capacity.pipe(Effect.provideContext(context));
    return handlers
      .handle("live", () => Effect.succeed({ status: "ok" as const, version: VERSION, buildId }))
      .handle("ready", () =>
        Effect.gen(function* () {
          if (Option.isSome(readyId)) {
            yield* HttpEffect.appendPreResponseHandler((_request, response) =>
              Effect.succeed(
                HttpServerResponse.setHeader(response, "x-alloco-ready", readyId.value),
              ),
            );
          }
          const checks = yield* readiness;
          const now = yield* Clock.currentTimeMillis;
          const observedAt = DateTime.makeUnsafe(now);
          const report = { version: VERSION, buildId, checks, observedAt };
          if (Readiness.isReady(checks)) return { status: "ready" as const, ...report };
          return yield* NotReady.make(report);
        }),
      )
      .handle("nodeStatus", () =>
        asCaller((principal) =>
          Effect.gen(function* () {
            // The credential is checked before anything is probed for it.
            const { cursor, value: summary } = yield* problems(
              NodeHealth.summary(principal).pipe(Effect.provideContext(healthServices)),
            );
            const checks = yield* readiness;
            const up = (name: (typeof checks)[number]["name"]) =>
              checks.some((check) => check.name === name && check.ready);
            const total = yield* capacity;
            const room = yield* Effect.option(diskRoom.room);
            const now = yield* Clock.currentTimeMillis;
            const status: NodeStatus = {
              engineUp: up("engine"),
              gatewayUp: up("gateway"),
              degraded: summary.degraded || !Readiness.isReady(checks),
              headroom: {
                cpuMillis: Option.getOrNull(
                  Option.map(total, ({ cpuMillis }) =>
                    left(FIRST_STEP.cpuMillis, cpuMillis, summary.committed.cpuMillis),
                  ),
                ),
                memoryMiB: Option.getOrNull(
                  Option.map(total, ({ memoryBytes }) =>
                    left(
                      FIRST_STEP.memoryMiB,
                      memoryBytes / Bytes.MiB,
                      summary.committed.memoryMiB,
                    ),
                  ),
                ),
                diskMiB: Option.getOrNull(
                  Option.map(room, (bytes) => left(FIRST_STEP.diskMiB, bytes / Bytes.MiB, 0)),
                ),
              },
              checkedAt: summary.checkedAt === null ? null : DateTime.makeUnsafe(summary.checkedAt),
              observedAt: DateTime.makeUnsafe(now),
            };
            return { cursor, status };
          }),
        ),
      );
  }),
);
