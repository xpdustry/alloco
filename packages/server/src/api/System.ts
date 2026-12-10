import { Api, type Principal, type System as Wire, VERSION } from "@alloco/contract";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { HttpApiBuilder } from "effect/http-api";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";

import { Authorizer } from "#access/Authorizer.ts";
import { Users } from "#access/Users.ts";
import * as BuildSettings from "#builds/BuildSettings.ts";
import * as Registries from "#catalog/Registries.ts";
import { CaddyContainer } from "#gateway/CaddyContainer.ts";
import { CaddySync } from "#gateway/CaddySync.ts";
import * as GatewaySettings from "#gateway/Settings.ts";
import * as StartSettings from "#lifecycle/StartSettings.ts";
import { UnitReconciler } from "#lifecycle/UnitReconciler.ts";
import { NodeBuild } from "#system/NodeBuild.ts";
import { SelfUpdate } from "#system/SelfUpdate.ts";
import { SystemBackups } from "#system/SystemBackups.ts";
import { SystemLogs } from "#system/SystemLogs.ts";

import { asCaller } from "./Callers.ts";
import { statusOf } from "./Gateway.ts";
import { problems, problemsUpstream } from "./ProblemMap.ts";

export const layer = HttpApiBuilder.group(
  Api,
  "system",
  Effect.fn("System.handlers")(function* (handlers) {
    const authorizer = yield* Authorizer;
    const users = yield* Users;
    const backups = yield* SystemBackups;
    const caddyContainer = yield* CaddyContainer;
    const caddySync = yield* CaddySync;
    const build = yield* NodeBuild;
    const logs = yield* SystemLogs;
    const updates = yield* SelfUpdate;
    const reconciler = yield* UnitReconciler;
    const registries = yield* Registries.Registries;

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

    return handlers
      .handle("listPeople", () =>
        asCaller((principal) =>
          problems(users.list(principal)).pipe(
            Effect.map(({ cursor, value }) => ({ cursor, people: value })),
          ),
        ),
      )
      .handle("createPerson", ({ payload }) =>
        asCaller((principal) =>
          problems(
            users.create(principal, {
              username: payload.username,
              password: Redacted.make(payload.password),
            }),
          ),
        ),
      )
      .handle("updatePerson", ({ params, payload }) =>
        asCaller((principal) => problems(users.update(principal, params.personId, payload))),
      )
      .handle("resetPassword", ({ params, payload }) =>
        asCaller((principal) =>
          problems(
            users.resetPassword(principal, params.personId, Redacted.make(payload.password)),
          ),
        ),
      )
      .handle("revokePersonSessions", ({ params }) =>
        asCaller((principal) => problems(users.revokeSessions(principal, params.personId))),
      )
      .handle("getSystem", () => asCaller((principal) => problemsUpstream(statusFor(principal))))
      .handle("getSystemUpdate", () => asCaller((principal) => problems(updates.status(principal))))
      .handle("checkSystemUpdate", () =>
        asCaller((principal) => problemsUpstream(updates.check(principal))),
      )
      .handle("startSystemUpdate", ({ payload }) =>
        asCaller((principal) => problemsUpstream(updates.start(principal, payload))),
      )
      .handle("readSystemLogs", ({ query }) =>
        asCaller((principal) => problems(logs.read(principal, query))),
      )
      .handle("getBuildSettings", () =>
        asCaller((principal) => problems(buildSettingsFor(principal))),
      )
      .handle("updateBuildSettings", ({ payload }) =>
        asCaller((principal) =>
          problems(
            authorizer.run(principal, "system.builds.update", {}, () =>
              Clock.currentTimeMillis.pipe(
                Effect.flatMap((now) => BuildSettings.write(payload, now)),
                Effect.map((saved) => ({ result: saved })),
              ),
            ),
          ),
        ),
      )
      .handle("getStartSettings", () =>
        asCaller((principal) => problems(startSettingsFor(principal))),
      )
      .handle("updateStartSettings", ({ payload }) =>
        asCaller((principal) =>
          problems(
            authorizer
              .run(principal, "node.settings.update", {}, () =>
                Clock.currentTimeMillis.pipe(
                  Effect.flatMap((now) => StartSettings.write(payload, now)),
                  Effect.map((saved) => ({ result: saved })),
                ),
              )
              .pipe(Effect.tap(() => reconciler.dispatch)),
          ),
        ),
      )
      .handle("getDockerHubCredential", () =>
        asCaller((principal) =>
          problems(
            authorizer
              .read(principal, (viewer) =>
                Effect.andThen(
                  viewer.require("node.settings.update", {}),
                  Registries.readDockerHub,
                ),
              )
              .pipe(Effect.map(({ value }) => value)),
          ),
        ),
      )
      .handle("updateDockerHubCredential", ({ payload }) =>
        asCaller((principal) =>
          problems(
            authorizer.run(principal, "node.settings.update", {}, () =>
              Clock.currentTimeMillis.pipe(
                Effect.flatMap((now) => registries.writeDockerHub(payload, now)),
                Effect.map((saved) => ({ result: saved })),
              ),
            ),
          ),
        ),
      )
      .handle("listSystemBackups", () =>
        asCaller((principal) =>
          problemsUpstream(backups.list(principal)).pipe(
            Effect.map((found) => ({ backups: found })),
          ),
        ),
      )
      .handle("createSystemBackup", () =>
        asCaller((principal) => problemsUpstream(backups.create(principal))),
      )
      .handle("deleteSystemBackup", ({ params }) =>
        asCaller((principal) => problemsUpstream(backups.remove(principal, params.backupId))),
      );
  }),
);
