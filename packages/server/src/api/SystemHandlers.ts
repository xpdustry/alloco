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
import { appendNodeHistory, Users } from "#access/PeopleService.ts";
import { Builds } from "#builds/BuildService.ts";
import * as BuildSettings from "#builds/BuildSettings.ts";
import * as Registries from "#catalog/Registries.ts";
import { CaddyContainer } from "#domains/CaddyContainer.ts";
import { CaddySync } from "#domains/CaddySync.ts";
import * as GatewaySettings from "#domains/GatewaySettings.ts";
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
import { asCaller, call, snapshot } from "./HandlerContext.ts";
import { problems } from "./ProblemMap.ts";

export const layer = HttpApiBuilder.group(
  Api,
  "system",
  Effect.fn("System.handlers")(function* (handlers) {
    const authorizer = yield* Authorizer;
    const users = yield* Users;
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

    const buildSettingsFor = (principal: Principal) =>
      authorizer
        .read(principal, (viewer) =>
          Effect.andThen(viewer.require("system.builds.read", {}), BuildSettings.readRevised),
        )
        .pipe(Effect.map(({ value }) => value));

    const startSettingsFor = (principal: Principal) =>
      authorizer
        .read(principal, (viewer) =>
          Effect.andThen(viewer.require("node.settings.update", {}), StartSettings.readRevised),
        )
        .pipe(Effect.map(({ value }) => value));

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
      .handle("getSystem", () => asCaller((principal) => problems(statusFor(principal))))
      .handle("getSystemUpdate", () => call(updates.status))
      .handle("checkSystemUpdate", () =>
        asCaller((principal) => problems(updates.check(principal))),
      )
      .handle("startSystemUpdate", ({ payload }) =>
        asCaller((principal) => problems(updates.start(principal, payload))),
      )
      .handle("restartSystem", () => asCaller((principal) => problems(updates.restart(principal))))
      .handle("getNodeSettings", () => call(nodeSettingsFor))
      .handle("updateNodeSettings", ({ payload }) =>
        call((principal) => saveNodeSettings(principal, payload)),
      )
      .handle("readSystemLogs", ({ query }) => call(logs.read, query))
      .handle("getBuildSettings", () => call(buildSettingsFor))
      .handle("updateBuildSettings", ({ payload }) =>
        call((principal) =>
          authorizer.run(principal, "system.builds.update", {}, () =>
            Clock.currentTimeMillis.pipe(
              Effect.flatMap((now) => BuildSettings.write(payload, now)),
              Effect.map((saved) => ({ result: saved })),
            ),
          ),
        ),
      )
      .handle("clearBuildCache", () =>
        asCaller((principal) =>
          problems(builds.clearCache(principal)).pipe(
            Effect.map((operationId) => ({ operationId })),
          ),
        ),
      )
      .handle("getStartSettings", () => call(startSettingsFor))
      .handle("updateStartSettings", ({ payload }) =>
        call((principal) =>
          authorizer
            .run(principal, "node.settings.update", {}, () =>
              Clock.currentTimeMillis.pipe(
                Effect.flatMap((now) => StartSettings.write(payload, now)),
                Effect.map((saved) => ({ result: saved })),
              ),
            )
            .pipe(Effect.tap(() => reconciler.dispatch)),
        ),
      )
      .handle("getDockerHubCredential", () =>
        call((principal) =>
          authorizer
            .read(principal, (viewer) =>
              Effect.andThen(viewer.require("node.settings.update", {}), Registries.readDockerHub),
            )
            .pipe(Effect.map(({ value }) => value)),
        ),
      )
      .handle("updateDockerHubCredential", ({ payload }) =>
        call((principal) =>
          authorizer.run(principal, "node.settings.update", {}, () =>
            Clock.currentTimeMillis.pipe(
              Effect.flatMap((now) => registries.writeDockerHub(payload, now)),
              Effect.map((saved) => ({ result: saved })),
            ),
          ),
        ),
      )
      .handle("listSystemBackups", () =>
        asCaller((principal) =>
          problems(backups.list(principal)).pipe(Effect.map((found) => ({ backups: found }))),
        ),
      )
      .handle("createSystemBackup", () =>
        asCaller((principal) => problems(backups.create(principal))),
      )
      .handle("deleteSystemBackup", ({ params }) =>
        asCaller((principal) => problems(backups.remove(principal, params.backupId))),
      )
      .handle("getOffsiteBackups", () => call(backups.offsite.status))
      .handle("listOffsiteBackups", () =>
        asCaller((principal) =>
          problems(backups.offsite.list(principal)).pipe(
            Effect.map((found) => ({ backups: found })),
          ),
        ),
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
