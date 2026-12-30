import { Api, type Principal, type System as Wire, VERSION } from "@alloco/contract";
import { nodeIdentityChanged } from "@alloco/core/events/EventDrafts.ts";
import * as Spans from "@alloco/core/fibers/Spans.ts";
import { MiB } from "@alloco/core/http/BoundedBody.ts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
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
import { ReadSql } from "#store/ReadSql.ts";
import type { Tx } from "#store/WriteSql.ts";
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
import { accepted, as, by, valueOf } from "./HandlerContext.ts";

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

    /** Reads settings in one snapshot, for those who may `action`. */
    const settings = <A, E>(
      who: Principal,
      action: "system.read" | "system.builds.read" | "node.settings.update",
      read: Effect.Effect<A, E, ReadSql>,
    ) =>
      valueOf(authorizer.read(who, (viewer) => Effect.andThen(viewer.require(action, {}), read)));
    const save = <A, E>(
      who: Principal,
      action: "system.builds.update" | "node.settings.update",
      write: (now: number) => Effect.Effect<A, E, Tx>,
    ) =>
      authorizer.run(who, action, {}, () =>
        Effect.map(Effect.flatMap(Clock.currentTimeMillis, write), (result) => ({ result })),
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

    const saveNodeSettings = (who: Principal, edit: Wire.NodeSettingsUpdate) =>
      authorizer
        .run(who, "node.settings.update", {}, (proof) =>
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
              hotUpdates: [
                ...saved.hotUpdates,
                ...(reachesOffsite ? [backups.offsite.wake] : []),
                ...(saved.changed.includes("crowdsec") ? [caddySync.wake] : []),
              ],
            };
          }),
        )
        .pipe(Effect.flatMap(withRestart));

    return handlers.handleAll({
      listPeople: by((who) => users.list(who).pipe(as("people"))),
      createPerson: by((who, { payload: { username, password } }) =>
        users.create(who, { username, password: Redacted.make(password) }),
      ),
      updatePerson: by((who, { params, payload }) => users.update(who, params.personId, payload)),
      resetPassword: by((who, { params, payload }) =>
        users.resetPassword(who, params.personId, Redacted.make(payload.password)),
      ),
      viewAsPerson: by((who, { params }) => users.view(who, params.personId)),
      revokePersonSessions: by((who, { params }) => users.revokeSessions(who, params.personId)),
      getSystem: by((who) =>
        Effect.gen(function* () {
          const saved = yield* settings(who, "system.read", GatewaySettings.read);
          const now = yield* Clock.currentTimeMillis;
          const container = yield* caddyContainer.status;
          const driven = yield* caddySync.status;
          const lastBackup = yield* backups.latest;
          return {
            version: VERSION,
            startedAt: DateTime.makeUnsafe(build.startedAt),
            uptimeSeconds: Math.max(0, Math.floor((now - build.startedAt) / 1000)),
            gateway: { container, config: statusOf(driven, saved.settings) },
            lastBackup: Option.getOrNull(lastBackup),
          };
        }),
      ),
      getSystemUpdate: by(updates.status),
      checkSystemUpdate: by(updates.check),
      startSystemUpdate: by((who, { payload }) => updates.start(who, payload)),
      restartSystem: by(updates.restart),
      getNodeSettings: by((who) =>
        Effect.flatMap(settings(who, "node.settings.update", nodeSettings.read), withRestart),
      ),
      updateNodeSettings: by((who, { payload }) => saveNodeSettings(who, payload)),
      readSystemLogs: by((who, { query }) => logs.read(who, query)),
      getBuildSettings: by((who) => settings(who, "system.builds.read", BuildSettings.readRevised)),
      updateBuildSettings: by((who, { payload }) =>
        save(who, "system.builds.update", (now) => BuildSettings.write(payload, now)),
      ),
      clearBuildCache: by((who) => accepted(builds.clearCache(who))),
      getStartSettings: by((who) =>
        settings(who, "node.settings.update", StartSettings.readRevised),
      ),
      updateStartSettings: by((who, { payload }) =>
        save(who, "node.settings.update", (now) => StartSettings.write(payload, now)).pipe(
          Effect.tap(() => reconciler.dispatch),
        ),
      ),
      getDockerHubCredential: by((who) =>
        settings(who, "node.settings.update", Registries.readDockerHub),
      ),
      updateDockerHubCredential: by((who, { payload }) =>
        save(who, "node.settings.update", (now) => registries.writeDockerHub(payload, now)),
      ),
      listSystemBackups: by((who) =>
        Effect.map(backups.list(who), (found) => ({ backups: found })),
      ),
      createSystemBackup: by(backups.create),
      deleteSystemBackup: by((who, { params }) => backups.remove(who, params.backupId)),
      getOffsiteBackups: by(backups.offsite.status),
      listOffsiteBackups: by((who) =>
        Effect.map(backups.offsite.list(who), (found) => ({ backups: found })),
      ),
      testOffsiteBackups: by(backups.offsite.test),
      getMasterKey: by(masterKey.status),
      exportMasterKey: (request) =>
        Effect.flatMap(clientAddress(caddySync), (address) =>
          by((who, { payload }: typeof request) =>
            masterKey.reveal(who, Redacted.make(payload.password), address),
          )(request),
        ).pipe(sayingWhen),
      confirmMasterKey: by((who, { payload }) => masterKey.confirm(who, payload)),
    });
  }),
);
