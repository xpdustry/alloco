import { Api, type Principal, type System as Wire, VERSION } from "@alloco/contract";
import { nodeIdentityChanged } from "@alloco/core/events/EventDrafts.ts";
import * as Spans from "@alloco/core/fibers/Spans.ts";
import { MiB } from "@alloco/core/http/BoundedBody.ts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { HttpServerRequest } from "effect/http";
import { HttpApiBuilder } from "effect/http-api";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";

import { Authorizer } from "#access/Authorizer.ts";
import { appendNodeHistory, People } from "#access/People.ts";
import { Builds } from "#builds/Builds.ts";
import * as BuildSettings from "#builds/BuildSettings.ts";
import * as Registries from "#catalog/Registries.ts";
import { CaddyContainer } from "#domains/CaddyContainer.ts";
import { CaddySync } from "#domains/CaddySync.ts";
import * as GatewaySettings from "#domains/GatewaySettings.ts";
import type { ReadSql } from "#store/ReadSql.ts";
import type { WriteSql } from "#store/WriteSql.ts";
import { MasterKey } from "#system/MasterKey.ts";
import { NodeBuild } from "#system/NodeBuild.ts";
import { NodeSettings } from "#system/NodeSettings.ts";
import { SelfUpdate } from "#system/SelfUpdate.ts";
import { SystemBackups } from "#system/SystemBackups.ts";
import { SystemLogs } from "#system/SystemLogs.ts";
import * as StartSettings from "#units/StartSettings.ts";
import * as Readiness from "#units/UnitReadinessTracker.ts";
import { UnitReconciler } from "#units/UnitReconciler.ts";

import { clientAddress, sayingWhen } from "./ClientAddress.ts";
import { statusOf } from "./GatewayHandlers.ts";
import { accepted, asCaller, call, snapshot, value } from "./HandlerContext.ts";
import { type Known, problems } from "./ProblemMap.ts";

export const layer = HttpApiBuilder.group(
  Api,
  "system",
  Effect.fn("System.handlers")(function* (handlers) {
    const authorizer = yield* Authorizer;
    const users = yield* People;
    const backups = yield* SystemBackups;
    const masterKey = yield* MasterKey;
    const caddyContainer = yield* CaddyContainer;
    const caddySync = yield* CaddySync;
    const build = yield* NodeBuild;
    const builds = yield* Builds;
    const logs = yield* SystemLogs;
    const updates = yield* SelfUpdate;
    const reconciler = yield* UnitReconciler;
    const registries = yield* Registries.Registries;
    const nodeSettings = yield* NodeSettings;
    const capacityContext = yield* Spans.services<Effect.Services<typeof Readiness.capacity>>();
    const hostCapacity = Readiness.capacity.pipe(Effect.provideContext(capacityContext));

    const statusFor = Effect.fn("System.status")(function* (principal: Principal) {
      const { value: settings } = yield* authorizer.read(principal, (viewer) =>
        Effect.andThen(viewer.require("system.read", {}), GatewaySettings.read),
      );
      const now = yield* Clock.currentTimeMillis;
      const container = yield* caddyContainer.status;
      const driven = yield* caddySync.status;
      const lastBackup = yield* backups.latest;
      const status: Wire.SystemStatus = {
        version: VERSION,
        startedAt: DateTime.makeUnsafe(build.startedAt),
        uptimeSeconds: Math.max(0, Math.floor((now - build.startedAt) / 1000)),
        gateway: { container, config: statusOf(driven, settings.settings) },
        lastBackup: Option.getOrNull(lastBackup),
      };
      return status;
    });

    const readSetting = <A, E extends Known>(
      action: "system.builds.read" | "node.settings.update",
      read: Effect.Effect<A, E, ReadSql>,
    ) =>
      value((principal) =>
        authorizer.read(principal, (viewer) => Effect.andThen(viewer.require(action, {}), read)),
      );

    const writeSetting = <A, E extends Known>(
      action: "system.builds.update" | "node.settings.update",
      write: (now: number) => Effect.Effect<A, E, ReadSql | WriteSql>,
    ) =>
      call((principal) =>
        authorizer.run(principal, action, {}, () =>
          Clock.currentTimeMillis.pipe(
            Effect.flatMap(write),
            Effect.map((saved) => ({ result: saved })),
          ),
        ),
      );

    const withRestart = (settings: Omit<Wire.NodeSettings, "restart" | "host">) =>
      Effect.zipWith(
        updates.restartable,
        hostCapacity,
        (restart, host): Wire.NodeSettings => ({
          ...settings,
          restart,
          host: Option.getOrNull(
            Option.map(host, ({ cpuMillis, memoryBytes }) => ({
              cpuMillis,
              memoryMib: Math.floor(memoryBytes / MiB),
            })),
          ),
        }),
        { concurrent: true },
      );

    const nodeSettingsFor = (principal: Principal) =>
      authorizer
        .read(principal, (viewer) =>
          Effect.andThen(viewer.require("node.settings.update", {}), nodeSettings.read),
        )
        .pipe(Effect.flatMap(({ value }) => withRestart(value)));

    const saveNodeSettings = (principal: Principal, edit: Wire.NodeSettingsUpdate) =>
      authorizer
        .run(principal, "node.settings.update", {}, (proof) =>
          Effect.gen(function* () {
            const now = yield* Clock.currentTimeMillis;
            const saved = yield* nodeSettings.write(edit, now);
            if (saved.changed.length === 0) return { result: saved.result };
            // Names only: the endpoint may carry a token in its query, the headers always do.
            const appended = yield* appendNodeHistory({
              actor: proof.actor,
              verb: "system.settings.changed",
              detail: {
                settings: saved.changed.join(","),
                restart: saved.result.pendingRestart.length > 0,
              },
              at: now,
            });
            const reachesOffsite =
              saved.changed.includes("systemBackupS3") ||
              saved.changed.includes("keepSystemBackups");
            return {
              result: saved.result,
              events: saved.changed.includes("nodeName")
                ? [appended, nodeIdentityChanged(now)]
                : [appended],
              hotUpdates: [...saved.hotUpdates, ...(reachesOffsite ? [backups.offsite.wake] : [])],
            };
          }),
        )
        .pipe(Effect.flatMap(withRestart));

    return handlers
      .handle("listPeople", () => snapshot("people", users.list))
      .handle("createPerson", ({ payload }) =>
        call(users.create, {
          username: payload.username,
          password: Redacted.make(payload.password),
        }),
      )
      .handle("updatePerson", ({ params, payload }) => call(users.update, params.personId, payload))
      .handle("resetPassword", ({ params, payload }) =>
        call(users.resetPassword, params.personId, Redacted.make(payload.password)),
      )
      .handle("viewAsPerson", ({ params }) => call(users.view, params.personId))
      .handle("revokePersonSessions", ({ params }) => call(users.revokeSessions, params.personId))
      .handle("getSystem", () => call(statusFor))
      .handle("getSystemUpdate", () => call(updates.status))
      .handle("checkSystemUpdate", () => call(updates.check))
      .handle("startSystemUpdate", ({ payload }) => call(updates.start, payload))
      .handle("restartSystem", () => call(updates.restart))
      .handle("getNodeSettings", () => call(nodeSettingsFor))
      .handle("updateNodeSettings", ({ payload }) => call(saveNodeSettings, payload))
      .handle("readSystemLogs", ({ query }) => call(logs.read, query))
      .handle("getBuildSettings", () =>
        readSetting("system.builds.read", BuildSettings.readRevised),
      )
      .handle("updateBuildSettings", ({ payload }) =>
        writeSetting("system.builds.update", (now) => BuildSettings.write(payload, now)),
      )
      .handle("clearBuildCache", () => Effect.map(call(builds.clearCache), accepted))
      .handle("getStartSettings", () =>
        readSetting("node.settings.update", StartSettings.readRevised),
      )
      .handle("updateStartSettings", ({ payload }) =>
        writeSetting("node.settings.update", (now) => StartSettings.write(payload, now)).pipe(
          Effect.tap(() => reconciler.dispatch),
        ),
      )
      .handle("getDockerHubCredential", () =>
        readSetting("node.settings.update", Registries.readDockerHub),
      )
      .handle("updateDockerHubCredential", ({ payload }) =>
        writeSetting("node.settings.update", (now) => registries.writeDockerHub(payload, now)),
      )
      .handle("listSystemBackups", () =>
        Effect.map(call(backups.list), (found) => ({ backups: found })),
      )
      .handle("createSystemBackup", () => call(backups.create))
      .handle("deleteSystemBackup", ({ params }) => call(backups.remove, params.backupId))
      .handle("getOffsiteBackups", () => call(backups.offsite.status))
      .handle("listOffsiteBackups", () =>
        Effect.map(call(backups.offsite.list), (found) => ({ backups: found })),
      )
      .handle("testOffsiteBackups", () => call(backups.offsite.test))
      .handle("getMasterKey", () => call(masterKey.status))
      .handle("exportMasterKey", ({ payload }) =>
        asCaller((principal) =>
          Effect.gen(function* () {
            const request = yield* HttpServerRequest.HttpServerRequest;
            const address = clientAddress(request, caddySync.verifyProxy);
            return yield* masterKey
              .reveal(principal, Redacted.make(payload.password), address)
              .pipe(problems, sayingWhen);
          }),
        ),
      )
      .handle("confirmMasterKey", ({ payload }) => call(masterKey.confirm, payload));
  }),
);
