import { Catalog, type Ids, Printable } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { Forbidden } from "#access/AccessErrors.ts";
import type { Viewer } from "#access/AccessPolicy.ts";
import { Authorizer } from "#access/Authorizer.ts";
import type { Principal } from "#access/PrincipalLoader.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { healthCheckOf, WriteDb } from "#store/WriteDb.ts";

import { HostCommand } from "./NodeContainer.ts";
import * as OffsiteBackups from "./OffsiteBackups.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
const OFFSITE_STALE_AFTER = 2 * DAY_MS;

const offsiteBackup = (
  configured: boolean,
  state: OffsiteBackups.State | null,
  now: number,
): Catalog.NodeHealthCheck => {
  const base = {
    id: "offsite-database-backup",
    title: "Off-site database backup",
    ranAt: DateTime.makeUnsafe(now),
  };
  if (!configured) {
    return {
      ...base,
      status: "report",
      title: "Database backups are only on this node",
      found: "Losing this node's disk loses the database and every backup of it.",
      effect: "Alloco copies each new database backup to the bucket.",
      fix: [{ text: "Add an S3 bucket." }],
    };
  }
  if (state === null) {
    return {
      ...base,
      status: "report",
      title: "The first off-site copy is on its way",
      found: "The first off-site copy has not been uploaded yet.",
      effect: "Until then, database backups are only stored on this node.",
      fix: [{ text: "Wait a few minutes. The upload starts on its own." }],
    };
  }
  const { newest, problem } = state;
  const at = newest === null ? null : DateTime.formatIso(DateTime.makeUnsafe(newest.createdAt));
  const last = at === null ? "The bucket has no copy yet." : `The newest copy is from ${at}.`;
  if (problem !== null) {
    return {
      ...base,
      status: "degraded",
      title: "Off-site database backups fail",
      found: `The last off-site upload failed: ${problem.detail}. ${last}`.replace("..", "."),
      effect: "Local database backups continue. Alloco retries the copy every hour.",
      fix: [
        { text: "Check the bucket's address, credentials and permissions." },
        { text: "Then test it in the panel, or with:" },
        { command: "alloco system backups offsite test" },
      ],
    };
  }
  if (newest === null || now - newest.createdAt > OFFSITE_STALE_AFTER) {
    return {
      ...base,
      status: "degraded",
      title: "The off-site database backup is old",
      found: `No off-site copy is newer than 2 days. ${last}`,
      effect: "Restoring from the bucket would bring back an old database.",
      fix: [
        {
          text: "Check that local database backups still run under Node → System → Database backups.",
        },
      ],
    };
  }
  return {
    ...base,
    status: "pass",
    found: `${last} The bucket holds ${state.copies === 1 ? "1 copy" : `${state.copies} copies`}.`,
    effect: "The database can be restored after losing this node's disk.",
    fix: null,
  };
};

const masterKeyBackup = (backedUpAt: number | null, now: number): Catalog.NodeHealthCheck => {
  const base = {
    id: "master-key-backup",
    title: "Master key backup",
    ranAt: DateTime.makeUnsafe(now),
  };
  return backedUpAt === null
    ? {
        ...base,
        status: "report",
        title: "No saved copy of the master key was confirmed",
        found: "Without it, a restored database cannot decrypt its secrets.",
        effect: "Database backups never include the key.",
        fix: [
          {
            text: "Save the key in your password manager and confirm it. It never changes, so once is enough.",
          },
        ],
      }
    : {
        ...base,
        status: "pass",
        found: `A saved copy of master.key was confirmed on ${DateTime.formatIso(DateTime.makeUnsafe(backedUpAt))}.`,
        effect: "A restored database can decrypt its secrets.",
        fix: null,
      };
};

interface Summary {
  readonly degraded: boolean;
  /** When the stored checks last ran; `null` before the first run. */
  readonly checkedAt: number | null;
  /** CPU and memory limits of every server meant to run, whatever its organisation. */
  readonly committed: { readonly cpuMillis: number; readonly memoryMiB: number };
}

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
          offsiteBackup(found.offsite !== null, found.offsite_backups_json, now),
          masterKeyBackup(found.master_key_backed_up_at, now),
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

/**
 * Needs `node: read` on the node; reads stored health checks, live findings, and live database
 * integrity.
 */
export const read = Effect.fn("NodeHealth.read")(function* (principal: Principal) {
  const authorizer = yield* Authorizer;
  const writeDb = yield* WriteDb;
  const alloco = yield* HostCommand;
  return yield* authorizer.read(principal, (viewer) =>
    Effect.andThen(
      viewer.require("node.health.read", {}),
      // Read live SQLite integrity from `WriteDb` in memory rather than from a stored row.
      Effect.zipWith(stored, writeDb.integrity, (checks, integrity): Catalog.NodeHealthReport => {
        const store = healthCheckOf(integrity, alloco);
        return { checks: store.status === "pass" ? [...checks, store] : [store, ...checks] };
      }),
    ),
  );
});

/**
 * What a member of the node may know of it: whether a check found it degraded, when the checks
 * last ran, and what its running servers are promised. Never a check's text. For a caller holding
 * a role anywhere on the node (a token, within its owner's rights); anyone else signed in is
 * refused.
 */
export const summary = Effect.fn("NodeHealth.summary")(function* (principal: Principal) {
  const authorizer = yield* Authorizer;
  const writeDb = yield* WriteDb;
  const alloco = yield* HostCommand;
  return yield* authorizer.read(principal, (viewer) =>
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
});
