import { Catalog, type Ids, Printable } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { Forbidden } from "#access/AccessErrors.ts";
import type { Viewer } from "#access/AccessPolicy.ts";
import { Authorizer, type ReadFailure, type Seen } from "#access/Authorizer.ts";
import type { Principal } from "#access/PrincipalLoader.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import type { NotFound } from "#store/StoreErrors.ts";
import { healthCheckOf, WriteDb } from "#store/WriteDb.ts";

import * as BackupChecks from "./BackupChecks.ts";
import { HostCommand } from "./NodeContainer.ts";
import * as OffsiteBackups from "./OffsiteBackups.ts";

interface Shape {
  /**
   * Needs `node: read` on the node; reads stored health checks, live findings, and live database
   * integrity.
   */
  readonly read: (
    principal: Principal,
  ) => Effect.Effect<Seen<Catalog.NodeHealthReport>, ReadFailure<Forbidden | NotFound>>;
  /**
   * What a member of the node may know of it: whether a check found it degraded, when the checks
   * last ran, and what its running servers are promised. Never a check's text. For a caller holding
   * a role anywhere on the node (a token, within its owner's rights); anyone else signed in is
   * refused.
   */
  readonly summary: (principal: Principal) => Effect.Effect<Seen<Summary>, ReadFailure<Forbidden>>;
}

interface Summary {
  readonly degraded: boolean;
  /** When the stored checks last ran; `null` before the first run. */
  readonly checkedAt: number | null;
  /** CPU and memory limits of every server meant to run, whatever its organisation. */
  readonly committed: { readonly cpuMillis: number; readonly memoryMiB: number };
}

export class NodeHealth extends Context.Service<NodeHealth, Shape>()("alloco/system/NodeHealth") {}

/** How often the node probes itself while every check passes. */
export const PROBE_EVERY_MS = 15 * 60_000;

/** Staleness cutoff (3 missed runs) after which a stored check degrades to `unknown`. */
export const STALE_AFTER_MS = 3 * PROBE_EVERY_MS;

export const unknownBecause = (
  check: Catalog.NodeHealthCheck,
  why: string,
): Catalog.NodeHealthCheck =>
  check.status === "unknown"
    ? check
    : {
        ...check,
        status: "unknown",
        found: `${why} Last result at ${DateTime.formatIso(check.ranAt)}: ${check.found}`,
        fix: check.fix ?? [
          { text: "Checks resume when the engine reconnects. Select Recheck to try now." },
        ],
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

const printableVolume = (volume: Catalog.HealthVolume): Catalog.HealthVolume => ({
  ...volume,
  name: Printable.escape(volume.name),
  projectName: Printable.escape(volume.projectName),
  servers: Arr.map(volume.servers, ({ id, name }) => ({ id, name: Printable.escape(name) })),
  ...(volume.note === undefined ? {} : { note: Printable.line(volume.note) }),
});

const printableStep = (step: Catalog.HealthStep): Catalog.HealthStep => {
  if ("text" in step) return { text: Printable.escape(step.text) };
  if ("heading" in step) return { heading: Printable.escape(step.heading) };
  if ("choices" in step) return { choices: Arr.map(step.choices, Printable.escape) };
  if ("path" in step) {
    const name = Printable.escape(step.name);
    const path = Printable.escape(step.path);
    return path === step.path ? { name, path } : { text: `${name}: ${path}` };
  }
  const shown = Printable.escape(step.command);
  return shown === step.command ? step : { text: shown };
};

const printableStorage = (storage: Catalog.HealthStorage): Catalog.HealthStorage => ({
  ...storage,
  largestVolumes: Arr.map(storage.largestVolumes, ({ volume, bytes }) => ({
    volume: printableVolume(volume),
    bytes,
  })),
});

const printableOrganisation = ({
  id,
  name,
}: {
  readonly id: Ids.OrgId;
  readonly name: string;
}) => ({
  id,
  name: Printable.escape(name),
});

/**
 * A check may quote a server, a volume, a file or a remote service: none of them may steer the
 * terminal it shows in, nor bring a command.
 */
export const printable = (check: Catalog.NodeHealthCheck): Catalog.NodeHealthCheck => {
  const { volumes, organisations, storage } = check;
  return {
    ...check,
    title: Printable.escape(check.title),
    found: Printable.escape(check.found),
    effect: Printable.escape(check.effect),
    fix: check.fix === null ? null : Arr.map(check.fix, printableStep),
    ...(volumes === undefined ? {} : { volumes: Arr.map(volumes, printableVolume) }),
    ...(organisations === undefined
      ? {}
      : { organisations: Arr.map(organisations, printableOrganisation) }),
    ...(storage === undefined ? {} : { storage: printableStorage(storage) }),
  };
};

const ChecksJson = Catalog.NodeHealthCheck.pipe(Schema.Array, Schema.fromJsonString);
const StoredRow = Schema.Struct({
  health_checks_json: ChecksJson,
  offsite: Schema.NullOr(Schema.String),
  offsite_backups_json: Schema.NullOr(Schema.fromJsonString(OffsiteBackups.State)),
  master_key_backed_up_at: Schema.NullOr(Schema.Int),
});
const FindingRow = Schema.Struct({
  check_json: Schema.fromJsonString(Catalog.NodeHealthCheck),
});
const CommittedRow = Schema.Struct({ cpu_millis: Schema.Finite, memory_mib: Schema.Finite });

const make = Effect.gen(function* () {
  const authorizer = yield* Authorizer;
  const writeDb = yield* WriteDb;
  const alloco = yield* HostCommand;

  const stored = ReadSql.use((sql) =>
    Effect.all(
      [
        sql`
          SELECT health_checks_json, offsite_backups_json, master_key_backed_up_at,
            json_extract(node_settings_json, '$.systemBackupS3.bucket') AS offsite
          FROM installation WHERE singleton = 1
        `.pipe(Rows.oneOption(StoredRow)),
        sql`SELECT check_json FROM health_finding ORDER BY id`.pipe(Rows.all(FindingRow)),
        Clock.currentTimeMillis,
      ],
      { concurrency: 1 },
    ).pipe(
      Effect.map(([row, findings, now]): ReadonlyArray<Catalog.NodeHealthCheck> => [
        ...Option.match(row, {
          onNone: (): ReadonlyArray<Catalog.NodeHealthCheck> => [],
          onSome: (found) => [
            BackupChecks.offsiteBackup(found.offsite !== null, found.offsite_backups_json, now),
            BackupChecks.masterKeyBackup(found.master_key_backed_up_at, now),
            ...asOf(found.health_checks_json, now),
          ],
        }),
        ...asOf(
          findings.map((finding) => finding.check_json),
          now,
        ),
      ]),
    ),
  );

  const read: Shape["read"] = (principal) =>
    authorizer.read(principal, (viewer) =>
      Effect.andThen(
        viewer.require("node.health.read", {}),
        // Read live SQLite integrity from `WriteDb` in memory rather than from a stored row.
        Effect.zipWith(stored, writeDb.integrity, (checks, integrity): Catalog.NodeHealthReport => {
          const store = healthCheckOf(integrity, alloco);
          return { checks: store.status === "pass" ? [...checks, store] : [store, ...checks] };
        }),
      ),
    );

  const committed = ReadSql.use(
    (sql) => sql`
      SELECT coalesce(sum(json_extract(u.limits_json, '$.cpuMillis')), 0) AS cpu_millis,
        coalesce(sum(json_extract(u.limits_json, '$.memoryMiB')), 0) AS memory_mib
      FROM unit u JOIN project p ON p.id = u.project_id AND p.deleted_at IS NULL
      WHERE u.deleted_at IS NULL AND u.wanted_state = 'running'
    `,
  ).pipe(Rows.one(CommittedRow));

  const belongs = Effect.fn("NodeHealth.belongs")(function* (viewer: Viewer) {
    const seen = viewer.organisationsSeen;
    if (seen === "all" || seen.size > 0) return;
    return yield* Forbidden.make({
      action: "node.status.read",
      reason: "Only members of this node read its status.",
      missing: [],
    });
  });

  const summary: Shape["summary"] = (principal) =>
    authorizer.read(principal, (viewer) =>
      Effect.andThen(
        belongs(viewer),
        Effect.all([stored, writeDb.integrity, committed], { concurrency: 1 }),
      ).pipe(
        Effect.map(([checks, integrity, held]): Summary => ({
          degraded: Arr.some(
            [...checks, healthCheckOf(integrity, alloco)],
            (check) => check.status === "degraded",
          ),
          checkedAt: Arr.isReadonlyArrayNonEmpty(checks)
            ? Math.max(...Arr.map(checks, (check) => DateTime.toEpochMillis(check.ranAt)))
            : null,
          committed: { cpuMillis: held.cpu_millis, memoryMiB: held.memory_mib },
        })),
      ),
    );

  return NodeHealth.of({ read, summary });
});

export const layer = Layer.effect(NodeHealth, make);
