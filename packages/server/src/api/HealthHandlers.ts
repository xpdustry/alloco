import {
  Api,
  Bytes,
  type NodeStatus,
  NotReady,
  Readiness as Ready,
  VERSION,
} from "@alloco/contract";
import * as Spans from "@alloco/core/fibers/Spans.ts";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { HttpEffect, HttpRouter, HttpServerRespondable, HttpServerResponse } from "effect/http";
import { HttpApiBuilder } from "effect/http-api";
import * as Option from "effect/Option";

import { DiskRoom } from "#storage/DiskRoom.ts";
import { NodeBuild } from "#system/NodeBuild.ts";
import * as NodeHealth from "#system/NodeHealth.ts";
import * as Readiness from "#units/UnitReadinessTracker.ts";

import { by } from "./HandlerContext.ts";

/**
 * `free` rounded down to `first` doubled some times over, or 0 below `first`: about how much room
 * there is, never exact enough to tell what another organisation just started or stopped.
 */
const left = (first: number, free: number) =>
  free < first ? 0 : first * 2 ** Math.floor(Math.log2(free / first));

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
    const diskRoom = yield* DiskRoom;
    const readiness = Readiness.check.pipe(Effect.provideContext(context));
    const capacity = Readiness.capacity.pipe(Effect.provideContext(context));
    const ready = Effect.gen(function* () {
      if (Option.isSome(readyId)) {
        yield* HttpEffect.appendPreResponseHandler((_request, response) =>
          Effect.succeed(HttpServerResponse.setHeader(response, "x-alloco-ready", readyId.value)),
        );
      }
      const checks = yield* readiness;
      const now = yield* Clock.currentTimeMillis;
      const observedAt = DateTime.makeUnsafe(now);
      const report = { version: VERSION, buildId, checks, observedAt };
      if (Readiness.isReady(checks)) return { status: "ready" as const, ...report };
      return yield* NotReady.make(report);
    });
    // v2026.12.16 and older run the update to this release, and only look for it here.
    const router = yield* HttpRouter.HttpRouter;
    yield* router.add(
      "GET",
      "/v1/ready",
      ready.pipe(
        Effect.flatMap((report) => Effect.orDie(HttpServerResponse.schemaJson(Ready)(report))),
        Effect.catch(HttpServerRespondable.toResponse),
      ),
    );
    return handlers
      .handle("live", () => Effect.succeed({ status: "ok" as const, version: VERSION, buildId }))
      .handle("ready", () => ready)
      .handleAll({
        nodeStatus: by((who) =>
          Effect.gen(function* () {
            // The credential is checked before anything is probed for it.
            const { cursor, value: summary } = yield* NodeHealth.summary(who);
            const checks = yield* readiness;
            const up = (name: (typeof checks)[number]["name"]) =>
              checks.some((check) => check.name === name && check.ready);
            const { committed } = summary;
            const total = yield* Effect.map(capacity, Option.getOrUndefined);
            const room = yield* Effect.map(Effect.option(diskRoom.room), Option.getOrUndefined);
            const now = yield* Clock.currentTimeMillis;
            const status: NodeStatus = {
              engineUp: up("engine"),
              gatewayUp: up("gateway"),
              degraded: summary.degraded || !Readiness.isReady(checks),
              headroom: {
                cpuMillis:
                  total === undefined ? null : left(250, total.cpuMillis - committed.cpuMillis),
                memoryMiB:
                  total === undefined
                    ? null
                    : left(256, total.memoryBytes / Bytes.MiB - committed.memoryMiB),
                diskMiB: room === undefined ? null : left(1024, room / Bytes.MiB),
              },
              checkedAt: summary.checkedAt === null ? null : DateTime.makeUnsafe(summary.checkedAt),
              observedAt: DateTime.makeUnsafe(now),
            };
            return { cursor, status };
          }),
        ),
      });
  }),
);
