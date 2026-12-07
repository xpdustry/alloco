import { Catalog } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { SqlClient } from "effect/sql";

import {
  Authorizer,
  type ReadFailure,
  type RunFailure,
  type RunOptions,
  type Seen,
} from "#access/Authorizer.ts";
import type { Forbidden } from "#access/Errors.ts";
import type { Principal } from "#access/PrincipalLoader.ts";
import { resourceChanged } from "#events/Drafts.ts";
import type { NotFound } from "#store/Errors.ts";
import * as Rows from "#store/Rows.ts";
import { healthCheckOf, WriteDb } from "#store/WriteDb.ts";

interface Shape {
  /**
   * Node admin only; reads stored health checks, live findings, and live database integrity. A
   * node admin's token asks its owner, then spends the approval like any approved call.
   */
  readonly read: (
    principal: Principal,
    options?: RunOptions,
  ) => Effect.Effect<
    Seen<Catalog.NodeHealthReport>,
    ReadFailure<Forbidden | NotFound> | RunFailure
  >;
  /** Replaces stored node health check results. */
  readonly write: (
    principal: Principal,
    report: Catalog.NodeHealthReport,
    options?: RunOptions,
  ) => Effect.Effect<Catalog.NodeHealthReport, RunFailure>;
}

export class NodeHealth extends Context.Service<NodeHealth, Shape>()("alloco/catalog/NodeHealth") {}

/** Staleness cutoff (3 missed 15-minute runs) after which a stored check degrades to `unknown`. */
export const STALE_AFTER_MS = 45 * 60_000;

export const unknownBecause = (
  check: Catalog.NodeHealthCheck,
  why: string,
): Catalog.NodeHealthCheck =>
  check.status === "unknown"
    ? check
    : {
        ...check,
        status: "unknown",
        found: `${why} Last result (${DateTime.formatIso(check.ranAt)}): ${check.found}`,
        fix: check.fix ?? "Checks resume when Docker reconnects. Select Recheck to try now.",
      };

export const asOf = (
  checks: ReadonlyArray<Catalog.NodeHealthCheck>,
  now: number,
): ReadonlyArray<Catalog.NodeHealthCheck> =>
  Arr.map(checks, (check) =>
    now - DateTime.toEpochMillis(check.ranAt) > STALE_AFTER_MS
      ? unknownBecause(check, "This check is out of date.")
      : check,
  );

const ChecksJson = Catalog.NodeHealthCheck.pipe(Schema.Array, Schema.fromJsonString);
const StoredRow = Schema.Struct({ health_checks_json: ChecksJson });
const FindingRow = Schema.Struct({
  check_json: Schema.fromJsonString(Catalog.NodeHealthCheck),
});
const encodeChecks = Schema.encodeEffect(ChecksJson);

const make = Effect.gen(function* () {
  const authorizer = yield* Authorizer;
  const writeDb = yield* WriteDb;

  const readAs = (principal: Principal) =>
    authorizer.read(principal, (viewer) =>
      Effect.andThen(
        // A token was authorized above, spending its approval.
        viewer.actor.kind === "token" ? Effect.void : viewer.require("node.health.read", {}),
        SqlClient.SqlClient.use((sql) =>
          Effect.all(
            [
              sql`SELECT health_checks_json FROM installation WHERE singleton = 1`.pipe(
                Rows.oneOption(StoredRow),
              ),
              sql`SELECT check_json FROM health_findings ORDER BY id`.pipe(Rows.all(FindingRow)),
              Clock.currentTimeMillis,
            ],
            { concurrency: 1 },
          ).pipe(
            Effect.map(([row, findings, now]): ReadonlyArray<Catalog.NodeHealthCheck> => [
              ...Option.match(row, {
                onNone: (): ReadonlyArray<Catalog.NodeHealthCheck> => [],
                onSome: (stored) => asOf(stored.health_checks_json, now),
              }),
              ...asOf(
                findings.map((finding) => finding.check_json),
                now,
              ),
            ]),
            // Read live SQLite integrity from `WriteDb` in memory rather than from a stored row.
            Effect.flatMap((stored) =>
              Effect.map(writeDb.integrity, (integrity): Catalog.NodeHealthReport => {
                const store = healthCheckOf(integrity);
                return {
                  checks: store.status === "pass" ? [...stored, store] : [store, ...stored],
                };
              }),
            ),
          ),
        ),
      ),
    );

  const read: Shape["read"] = (principal, options) =>
    (principal.kind === "token"
      ? Effect.asVoid(authorizer.authorize(principal, "node.health.read", {}, {}, options))
      : Effect.void
    ).pipe(Effect.andThen(readAs(principal)));

  const write: Shape["write"] = (principal, report, options) =>
    authorizer.run(
      principal,
      "node.settings.update",
      {},
      report,
      Effect.fn("NodeHealth.write")(function* () {
        const sql = yield* SqlClient.SqlClient;
        const json = yield* encodeChecks(report.checks).pipe(
          Effect.catchTags({ SchemaError: Effect.die }),
        );
        yield* sql`UPDATE installation SET health_checks_json = ${json} WHERE singleton = 1`;
        const now = yield* Clock.currentTimeMillis;
        return {
          result: report,
          events: [
            resourceChanged({
              scope: "node",
              resourceId: null,
              revision: null,
              kind: "node_health",
              now,
            }),
          ],
        };
      }),
      options,
    );

  return NodeHealth.of({ read, write });
});

export const layer = Layer.effect(NodeHealth, make);
