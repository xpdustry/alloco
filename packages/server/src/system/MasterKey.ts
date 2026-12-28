/** Hands `master.key` to a node admin to save elsewhere, and records that a saved copy exists. */
import { type System as Wire } from "@alloco/contract";
import { resourceChanged } from "@alloco/core/events/EventDrafts.ts";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import type { Forbidden } from "#access/AccessErrors.ts";
import { Authenticator } from "#access/Authenticator.ts";
import { Authorizer, type ReadFailure, type Refusal, type RunFailure } from "#access/Authorizer.ts";
import { appendNodeHistory } from "#access/PeopleService.ts";
import type { Principal } from "#access/PrincipalLoader.ts";
import * as Alerts from "#ops/AlertService.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import * as KeyFile from "#store/KeyFile.ts";
import { KeyRing } from "#store/KeyRing.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { Invalid, type NotFound } from "#store/StoreErrors.ts";
import { WriteSql } from "#store/WriteSql.ts";

import { LoginThrottle } from "./LoginThrottle.ts";
import type { LoginThrottled } from "./SystemErrors.ts";

interface Shape {
  readonly status: (
    principal: Principal,
  ) => Effect.Effect<Wire.MasterKeyStatus, ReadFailure<Forbidden | NotFound>>;
  /** For a signed-in node admin who enters their password again; wrong ones are throttled per `address`. */
  readonly reveal: (
    principal: Principal,
    password: Redacted.Redacted<string>,
    address: string,
  ) => Effect.Effect<Wire.MasterKey, RunFailure | ReadFailure<Refusal> | Invalid | LoginThrottled>;
  readonly confirm: (
    principal: Principal,
    saved: Wire.MasterKeyConfirm,
  ) => Effect.Effect<Wire.MasterKeyStatus, RunFailure<Invalid>>;
}

export class MasterKey extends Context.Service<MasterKey, Shape>()("alloco/system/MasterKey") {}

const StatusRow = Schema.Struct({ id: Schema.String, at: Schema.NullOr(Schema.Int) });

const BACKUP_ALERT = "master_key_not_backed_up";

export const ensureBackupAlert = CommitCoordinator.use(({ commit }) =>
  commit(
    Effect.gen(function* () {
      const sql = yield* WriteSql;
      const missing = yield* sql`
        SELECT count(*) AS count FROM installation
        WHERE master_key_backed_up_at IS NULL AND NOT EXISTS (
          SELECT 1 FROM alert WHERE kind = ${BACKUP_ALERT} AND subject = 'node' AND resolved_at IS NULL
        )
      `.pipe(Rows.count);
      if (missing === 0) return { result: undefined };
      const opened = yield* Alerts.raise({
        kind: BACKUP_ALERT,
        scope: "node",
        subject: "node",
        severity: "critical",
        summary:
          "Save your master key. Without it, a restored database cannot decrypt its secrets.",
        detail: {},
        at: yield* Clock.currentTimeMillis,
      });
      return { result: undefined, events: [opened] };
    }),
  ),
);

const make = Effect.gen(function* () {
  const authorizer = yield* Authorizer;
  const authenticator = yield* Authenticator;
  const throttle = yield* LoginThrottle;
  const { fingerprint, masterKey } = yield* KeyRing;

  const read = ReadSql.use((sql) =>
    sql`SELECT id, master_key_backed_up_at AS at FROM installation WHERE singleton = 1`.pipe(
      Rows.one(StatusRow),
      Effect.map(({ id, at }): Wire.MasterKeyStatus => ({
        fingerprint,
        installationId: id,
        masterKeyBackedUpAt: at === null ? null : DateTime.makeUnsafe(at),
      })),
    ),
  );

  const status: Shape["status"] = (principal) =>
    authorizer
      .read(principal, (viewer) => Effect.andThen(viewer.require("system.read", {}), read))
      .pipe(Effect.map(({ value }) => value));

  const reveal: Shape["reveal"] = Effect.fn("MasterKey.reveal")(
    function* (principal, password, address) {
      const { actor } = yield* authorizer.vouch(principal, "masterKey.manage", {});
      if (actor.kind !== "person") return yield* Effect.die("masterKey.manage admitted a token");
      yield* throttle.guard(
        `confirm:${address}`,
        `confirm:${actor.personId}`,
        authenticator.confirmPassword({ kind: "session", id: actor.sessionId }, password),
        (error) => error._tag === "Invalid",
      );
      return yield* authorizer.run(principal, "masterKey.manage", {}, (proof) =>
        Effect.gen(function* () {
          const { installationId } = yield* read;
          const appended = yield* appendNodeHistory({
            actor: proof.actor,
            verb: "system.masterKey.exported",
            detail: {},
            at: yield* Clock.currentTimeMillis,
          });
          const revealed: Wire.MasterKey = {
            key: Redacted.value(masterKey),
            fingerprint,
            installationId,
          };
          return { result: revealed, events: [appended] };
        }),
      );
    },
  );

  const matches = (saved: Wire.MasterKeyConfirm) => {
    if ("fingerprint" in saved) return saved.fingerprint === fingerprint;
    const key = KeyFile.parse(saved.key.trim());
    return typeof key !== "string" && KeyFile.fingerprintOf(key) === fingerprint;
  };

  const confirm: Shape["confirm"] = (principal, saved) =>
    authorizer.run(principal, "masterKey.manage", {}, (proof) =>
      Effect.gen(function* () {
        if (!matches(saved)) {
          return yield* Invalid.make({
            code: "wrong_master_key",
            detail: "This is not the master key of this node.",
            pointer: "fingerprint" in saved ? "/fingerprint" : "/key",
          });
        }
        const now = yield* Clock.currentTimeMillis;
        const sql = yield* WriteSql;
        yield* sql`UPDATE installation SET master_key_backed_up_at = ${now} WHERE singleton = 1`;
        const appended = yield* appendNodeHistory({
          actor: proof.actor,
          verb: "system.masterKey.confirmed",
          detail: {},
          at: now,
        });
        return {
          result: yield* read,
          events: [
            appended,
            ...(yield* Alerts.resolve(BACKUP_ALERT, "node", now)),
            ...Arr.map(["master_key", "node_health"] as const, (kind) =>
              resourceChanged({ scope: "node", resourceId: null, revision: null, kind, now }),
            ),
          ],
        };
      }),
    );

  return MasterKey.of({ status, reveal, confirm });
});

export const layer = Layer.effect(MasterKey, make);
