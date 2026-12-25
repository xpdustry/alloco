/**
 * Optional offline conversion for existing organisations, projects and servers. Nodes that
 * skip it can keep using long IDs.
 *
 * Before stopping the node, persist its restart policy in `ids.shortening`. Add the ID map
 * before committing the SQLite rewrite. If the rewrite commits but a directory move fails,
 * leave the node stopped so the next run can finish the moves using that map. Before the
 * commit, a failed run can safely restart the node with its original IDs.
 */
import { FileMode, Ids, IdSuffix } from "@alloco/contract";
import { Logger } from "@alloco/core/observability/Logger.ts";
import * as ConsoleBroker from "@alloco/runtime/console/ConsoleBroker.ts";
import * as Engine from "@alloco/runtime/engine/Engine.ts";
import type { ContainerSummary } from "@alloco/runtime/engine/EngineTypes.ts";
import { Label } from "@alloco/runtime/engine/Labels.ts";
import { SelfContainers } from "@alloco/runtime/engine/SelfContainerSpecs.ts";
import { RestartPolicy, type SelfContainer } from "@alloco/runtime/engine/SelfObjects.ts";
import { type Recorded, straysOf } from "@alloco/runtime/engine/UnitContainer.ts";
import { Host } from "@alloco/runtime/host/Host.ts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as AppliedContainers from "#catalog/AppliedContainers.ts";
import * as OfflineStore from "#store/OfflineStore.ts";
import * as Preflight from "#store/Preflight.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as StoreSchema from "#store/Schema.ts";
import { WriteDb } from "#store/WriteDb.ts";
import { WriteSql, provideSql } from "#store/WriteSql.ts";
import * as GracefulStop from "#units/GracefulStop.ts";

import * as BackupManifests from "./BackupManifests.ts";
import { HELPER } from "./InstallSettings.ts";
import * as NodeEngine from "./NodeEngine.ts";
import * as Recovery from "./Recovery.ts";
import { copyDurably, otherNode, parkContainer, readSettings } from "./UpdateParts.ts";

const ID = `(?:org|prj|unt)_${IdSuffix.LONG_SUFFIX_PATTERN}`;
const LONG = new RegExp(`(?<![0-9a-z])${ID}(?![0-9a-z])`, "gu");
const WHOLE = new RegExp(`^${ID}$`, "u");
const MAP_FILE = "ids.shortening";
const PRIVATE = { mode: FileMode.of({ owner: { r: true, w: true } }), maxBytes: 2 ** 30 };
const PRIVATE_DIRECTORY = FileMode.of({ owner: { r: true, w: true, x: true } });
const IdRows = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ id: Schema.String, live: Schema.Finite })),
);
/** The node's restart policy, and the new ID of each old one once they are minted. */
const Leftover = Schema.fromJsonString(
  Schema.Struct({
    policy: RestartPolicy,
    ids: Schema.Record(Schema.String, Schema.String),
  }),
);
const encodeLeftover = Schema.encodeEffect(Leftover);
const decodeLeftover = Schema.decodeUnknownEffect(Leftover);

const quoted = (name: string) => `"${name.replaceAll('"', '""')}"`;
const prefixOf = (id: string) =>
  id.startsWith("org") ? "org" : id.startsWith("prj") ? "prj" : "unt";

/** The long IDs of organisations, then projects, then servers, oldest first; deleted ones too. */
const longIds = ReadSql.use((sql) =>
  sql`
    SELECT id, live FROM (
      SELECT id, created_at, deleted_at IS NULL AS live, 1 AS o FROM organisation
      UNION ALL SELECT id, created_at, deleted_at IS NULL, 2 FROM project
      UNION ALL SELECT id, created_at, deleted_at IS NULL, 3 FROM unit)
    ORDER BY o, created_at, id
  `.pipe(
    Effect.flatMap(IdRows),
    Effect.map((rows) => rows.filter((row) => WHOLE.test(row.id))),
  ),
);

const schemaVersion = ReadSql.use(
  (sql) =>
    sql<{ v: number }>`SELECT coalesce(max(migration_id), 0) AS v FROM effect_sql_migrations`,
);
const installationId = ReadSql.use(
  (sql) => sql<{ id: string }>`SELECT id FROM installation WHERE singleton = 1`,
);

const holdsOld = (map: ReadonlyMap<string, string>, text: string) =>
  (text.match(LONG) ?? []).some((id) => map.has(id));

/**
 * One column's text values with the whole IDs `map` holds replaced, by row (`keys` name it); or,
 * without `write`, whether one still holds one.
 */
const visitColumn = Effect.fn("ShortenIds.visitColumn")(function* (
  map: ReadonlyMap<string, string>,
  write: boolean,
  table: string,
  column: string,
  keys: ReadonlyArray<string>,
) {
  const sql = yield* WriteSql;
  const c = quoted(column);
  const rows = yield* sql.unsafe<Record<string, unknown> & { v: string }>(
    `SELECT ${c} AS v, ${keys.map((key, i) => `${key} AS k${i}`).join(", ")}
     FROM ${quoted(table)} WHERE typeof(${c}) = 'text'
       AND (instr(${c}, 'org_') > 0 OR instr(${c}, 'prj_') > 0 OR instr(${c}, 'unt_') > 0)`,
  );
  if (!write) return rows.some((row) => holdsOld(map, row.v));
  const where = keys.map((key) => `${key} = ?`).join(" AND ");
  for (const row of rows) {
    const next = row.v.replace(LONG, (id) => map.get(id) ?? id);
    if (next === row.v) continue;
    const at = keys.map((_, i) => row[`k${i}`]);
    yield* sql.unsafe(`UPDATE ${quoted(table)} SET ${c} = ? WHERE ${where}`, [next, ...at]);
  }
  return false;
});

/**
 * Every text value of every table, JSON included, through `visitColumn`; returns the columns that
 * still hold an old ID. `secret_version` stays as it is: each secret is sealed with its scope and key
 * name and opened with them as its row has them (`Secrets.decryptVersion`), so nothing is opened
 * or sealed again.
 */
const visit = Effect.fn("ShortenIds.visit")(function* (
  map: ReadonlyMap<string, string>,
  write: boolean,
) {
  const sql = yield* ReadSql;
  const left: Array<string> = [];
  const tables = yield* sql<{ name: string; wr: number }>`
    SELECT name, wr FROM pragma_table_list
    WHERE schema = 'main' AND type = 'table' AND name NOT LIKE 'sqlite%'`;
  for (const table of tables) {
    const columns = yield* sql<{ name: string; pk: number }>`
      SELECT name, pk FROM pragma_table_info(${table.name})`;
    const keys =
      table.wr === 1 ? columns.filter((c) => c.pk > 0).map((c) => quoted(c.name)) : ["rowid"];
    if (table.name === "secret_version") continue;
    for (const { name } of columns) {
      if (yield* visitColumn(map, write, table.name, name, keys))
        left.push(`${table.name}.${name}`);
    }
  }
  return left;
});

/**
 * Replaces the old IDs everywhere, in the caller's transaction, with every trigger dropped and put
 * back as it was (four forbid updates, others would act on them) and foreign keys checked at
 * commit. An old ID left after it fails it, naming where.
 */
export const rewrite = Effect.fn("ShortenIds.rewrite")(function* (
  map: ReadonlyMap<string, string>,
) {
  const sql = yield* WriteSql;
  yield* sql`PRAGMA defer_foreign_keys = ON`;
  const triggers = yield* sql<{ name: string; sql: string }>`
    SELECT name, sql FROM sqlite_master WHERE type = 'trigger'`;
  for (const trigger of triggers) yield* sql.unsafe(`DROP TRIGGER ${quoted(trigger.name)}`);
  yield* visit(map, true);
  const left = yield* visit(map, false);
  if (left.length > 0) {
    return yield* Recovery.refuse(`old IDs are still in ${left.join(", ")}: nothing was changed`);
  }
  for (const trigger of triggers) yield* sql.unsafe(trigger.sql);
});

export interface Plan {
  readonly organisations: number;
  readonly projects: number;
  readonly servers: number;
}

/** What the panel shows: deleted ones get short IDs too, uncounted. */
const planOf = (rows: ReadonlyArray<{ readonly id: string; readonly live: number }>): Plan => {
  const live = (prefix: string) =>
    rows.filter((row) => row.live === 1 && row.id.startsWith(prefix)).length;
  return { organisations: live("org"), projects: live("prj"), servers: live("unt") };
};

/**
 * Refuses a database another release made, as opening it would migrate it first, and while an
 * update, a restore-db or an operation is unfinished. Changes nothing.
 */
const refuseUnfinished = Effect.fn("ShortenIds.refuseUnfinished")(function* (dataDir: string) {
  const [schema] = yield* OfflineStore.read(`${dataDir}/${Preflight.DATABASE}`, schemaVersion);
  const version = schema?.v ?? 0;
  if (version !== StoreSchema.LATEST_MIGRATION) {
    return yield* Recovery.refuse(
      version < StoreSchema.LATEST_MIGRATION
        ? `the database is at schema ${version}, older than this release's ${StoreSchema.LATEST_MIGRATION}: update the node to this release first, then run this again`
        : `the database is at schema ${version}, newer than this release's ${StoreSchema.LATEST_MIGRATION}: run this from the release the node runs`,
    );
  }
  yield* Recovery.refuseUnsettledUpdate(dataDir);
  const swap = yield* Preflight.swapLeftovers(dataDir);
  if (swap.length > 0) {
    return yield* Recovery.refuse(`restore-db is unfinished (${swap.join(", ")}): finish it`);
  }
  const [busy] = yield* OfflineStore.unfinishedOperations(`${dataDir}/${Preflight.DATABASE}`);
  if (busy !== undefined) {
    return yield* Recovery.refuse(`operation ${busy.id} (${busy.kind}) is unfinished: wait for it`);
  }
});

/** Copies the database as a system backup does, so `alloco recover restore-db` takes it back. */
const backUp = Effect.fn("ShortenIds.backUp")(function* (dataDir: string, dir: string) {
  const fs = yield* FileSystem.FileSystem;
  const database = `${dataDir}/${Preflight.DATABASE}`;
  yield* OfflineStore.checkpoint(database);
  yield* fs.makeDirectory(dir, { recursive: true, mode: PRIVATE_DIRECTORY });
  const id = yield* Ids.random("sbk");
  const sha256 = yield* copyDurably(database, dir, `${id}.db`);
  const { size } = yield* fs.stat(`${dir}/${id}.db`);
  const createdAt = yield* Clock.currentTimeMillis;
  const manifest = yield* BackupManifests.encode({
    id,
    kind: "manual",
    createdAt,
    sizeBytes: Number(size),
    sha256,
    object: `${id}.db`,
  });
  const bytes = Stream.make(new TextEncoder().encode(manifest));
  yield* (yield* Host).writeStreamToFile(dir, `${id}.json`, bytes, PRIVATE);
  return id;
});

/**
 * The servers' containers alloco names: their names, which it gives, vouch for their labels.
 * Refuses, naming them, a container with a server's labels under another name and one that is not
 * a server on a project network: alloco neither stops nor removes those.
 */
const serversOf = Effect.fn("ShortenIds.serversOf")(function* (recorded: Recorded) {
  const engine = yield* Engine.Engine;
  const found = yield* engine.listContainers({ [Label.kind]: "server" });
  const strays = straysOf(engine.installation, found, recorded);
  const named = found.flatMap((server) => {
    const unit = server.labels[Label.unit] ?? "";
    return strays.includes(server) || unit === "" ? [] : [{ server, unit }];
  });
  const ours = new Set<string>(named.map(({ server }) => server.id));
  const listed = yield* engine.listNetworks({ [Label.kind]: "project-network" });
  const networks = yield* Effect.forEach(listed, (network) => engine.inspectNetwork(network.id), {
    concurrency: 8,
  });
  const strangers = [
    ...found.filter((server) => !ours.has(server.id)).map((stray) => stray.name),
    ...networks.flatMap((network) =>
      network.containers.filter((id) => !ours.has(id)).map((id) => `${id} on ${network.name}`),
    ),
  ];
  if (strangers.length > 0) {
    return yield* Recovery.refuse(
      `alloco does not run ${strangers.join(", ")}: remove them, or take them off its networks, then run this again`,
    );
  }
  const running = named.filter(({ server }) => !["exited", "created"].includes(server.state));
  return { named, running, networks };
});

/**
 * Records why each running server stops, as the node does before a stop: the next boot reads its
 * end as planned and starts it again, whether it boots on the converted database or on the copy.
 */
const intend = Effect.fn("ShortenIds.intend")(function* (
  running: ReadonlyArray<{ readonly server: ContainerSummary; readonly unit: string }>,
) {
  const { sql } = yield* WriteDb;
  const at = yield* Clock.currentTimeMillis;
  for (const { server, unit } of running) {
    yield* sql`
      INSERT INTO stop_intent (unit_id, container_id, reason, recorded_at)
      SELECT ${unit}, ${server.id}, 'Stopped to shorten its ID.', ${at}
      WHERE EXISTS (SELECT 1 FROM unit WHERE id = ${unit}) AND NOT EXISTS
        (SELECT 1 FROM stop_intent WHERE container_id = ${server.id} AND ended_at IS NULL)`;
  }
});

/**
 * Stops every running server its own way (the recipe's save and stop, its grace time), then
 * removes this installation's server containers and project networks. Wanted states stay: the
 * next boot starts what ran and makes its container anew.
 */
const quiesce = Effect.fn("ShortenIds.quiesce")(function* (
  servers: Effect.Success<ReturnType<typeof serversOf>>,
) {
  const engine = yield* Engine.Engine;
  const broker = yield* ConsoleBroker.ConsoleBroker;
  const { sql } = yield* WriteDb;
  const graceful = yield* GracefulStop.make;
  const stop = Effect.fn("ShortenIds.stop")(function* (server: ContainerSummary, unit: string) {
    const [run] = yield* sql<{ generation: number }>`
      SELECT generation FROM run WHERE container_id = ${server.id} AND exited_at IS NULL`;
    yield* broker.attach(unit, server.id, run?.generation ?? 0).pipe(Effect.ignore);
    yield* graceful.stop(Ids.UnitId.make(unit), server.id);
    yield* broker.detach(unit);
  });
  yield* Effect.forEach(servers.running, ({ server, unit }) => stop(server, unit), {
    concurrency: 8,
    discard: true,
  });
  const gone = { EngineNotFound: () => Effect.void } as const;
  yield* Effect.forEach(
    servers.named,
    ({ server }) => engine.removeContainer(server.id, { force: true }).pipe(Effect.catchTags(gone)),
    { concurrency: 8, discard: true },
  );
  yield* Effect.forEach(
    servers.networks,
    (network) => engine.removeNetwork(network.id).pipe(Effect.catchTags(gone)),
    { concurrency: 1, discard: true },
  );
});

interface Folders {
  readonly dataDir: string;
  readonly volumesDir: string;
  readonly managedDir: string;
}

const foldersOf = ({ dataDir, volumesDir, managedDir }: Folders) => ({
  consoles: `${dataDir}/console`,
  caches: `${volumesDir}/.builds/cache`,
  managed: managedDir,
});

/** Whether a folder still goes by an ID `map` replaced. */
const movesLeft = Effect.fn("ShortenIds.movesLeft")(function* (
  folders: Folders,
  map: ReadonlyMap<string, string>,
) {
  const fs = yield* FileSystem.FileSystem;
  for (const dir of Object.values(foldersOf(folders))) {
    const names = (yield* fs.exists(dir)) ? yield* fs.readDirectory(dir) : [];
    if (names.some((name) => map.has(name))) return true;
  }
  return false;
});

/**
 * Moves each console (old run logs keep opening) and project build cache to its new ID and deletes
 * each server's old managed folder, which its next start renders anew.
 */
const moveFolders = Effect.fn("ShortenIds.moveFolders")(function* (
  folders: Folders,
  map: ReadonlyMap<string, string>,
) {
  const fs = yield* FileSystem.FileSystem;
  const host = yield* Host;
  const { consoles, caches } = foldersOf(folders);
  const move = Effect.fn("ShortenIds.move")(function* (dir: string, from: string, to: string) {
    if ((yield* fs.exists(`${dir}/${from}`)) && !(yield* fs.exists(`${dir}/${to}`))) {
      yield* fs.rename(`${dir}/${from}`, `${dir}/${to}`);
    }
  });
  for (const [from, to] of map) {
    yield* move(consoles, from, to);
    if (from.startsWith("prj")) yield* move(caches, from, to);
    if (from.startsWith("unt")) yield* host.removeTreeAt(folders.managedDir, from);
  }
  for (const dir of [consoles, caches, folders.managedDir]) {
    if (yield* fs.exists(dir)) yield* Preflight.syncDirectory(dir);
  }
});

/** How a run ended: nothing to shorten, declined, a stopped run's moves finished, or shortened. */
export type Outcome = "nothing" | "declined" | "moved" | "shortened";

/**
 * Where a run that parked the node, or found it parked, and did not finish left it: `parked` with
 * folders to move, `started` or `stopped` with its IDs as they were, `unstarted` with all done but
 * the start.
 */
export type Left = "parked" | "started" | "stopped" | "unstarted";

export interface Shortened extends Plan {
  readonly outcome: Outcome;
  /** The copy taken first; `null` when nothing was left to change in the database. */
  readonly backup: string | null;
  readonly stopped: number;
}

export interface Copy {
  readonly backup: string;
  readonly dir: string;
  readonly installation: string;
}

const writeLeftover = Effect.fn("ShortenIds.writeLeftover")(function* (
  dataDir: string,
  leftover: typeof Leftover.Type,
) {
  const text = yield* encodeLeftover(leftover);
  const bytes = Stream.make(new TextEncoder().encode(text));
  yield* (yield* Host).writeStreamToFile(dataDir, MAP_FILE, bytes, PRIVATE);
});

/** What an earlier run left, if one did. A file nobody can read is refused: what it knew is needed. */
const readLeftover = Effect.fn("ShortenIds.readLeftover")(function* (dataDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = `${dataDir}/${MAP_FILE}`;
  if (!(yield* fs.exists(path))) return undefined;
  return yield* fs.readFileString(path).pipe(
    Effect.flatMap(decodeLeftover),
    Effect.catch(() =>
      Recovery.refuse(
        `${path}, which an earlier run left, cannot be read. It says which folders are to move and how alloco restarts: make it readable, or go back to the copy that run named`,
      ),
    ),
  );
});

/**
 * How this run finds the node. `parked` by an earlier run, whose file has the policy the node had
 * then; beside a node that runs under a policy of its own, the file is `stale`. `committed` when
 * that run shortened the IDs and stopped before it moved every folder.
 */
const foundAs = Effect.fn("ShortenIds.foundAs")(function* (
  folders: Folders,
  node: SelfContainer,
  longLeft: boolean,
) {
  const pending = yield* readLeftover(folders.dataDir);
  const own = node.restartPolicy;
  const ids = pending?.ids ?? {};
  const moves = new Map(Object.entries(ids));
  const parked = pending !== undefined && (!node.running || own === "no");
  const committed = !longLeft && moves.size > 0 && (parked || (yield* movesLeft(folders, moves)));
  const stale = pending !== undefined && !parked;
  return { policy: parked ? pending.policy : own, ids, moves, parked, committed, stale };
});

/** How far a run is: `untouched` before it parks the node, `over` once the node runs again. */
type Stage = "untouched" | "parked" | "committed" | "moved" | "over";

/** What to do with the node when a run ends at `stage`, and `say` where that leaves it. */
const leave = <E, R, R2>(
  stage: Stage,
  restore: Effect.Effect<void, E, R>,
  say: (where: Left) => Effect.Effect<void, never, R2>,
): Effect.Effect<void, never, R | R2> => {
  switch (stage) {
    case "untouched":
    case "over":
      return Effect.void;
    case "committed":
      return say("parked");
    case "moved":
      return say("unstarted");
    case "parked":
      return Effect.matchEffect(restore, {
        onFailure: () => say("stopped"),
        onSuccess: () => say("started"),
      });
  }
};

/**
 * Check the plan and ask for confirmation before stopping the node. Report the backup path
 * before stopping servers. On failure or interruption, report the last completed stage and
 * whether the node restarted. A committed conversion resumes without another prompt.
 */
export const run = Effect.fn("ShortenIds.run")(function* (options: {
  readonly dataDir: string;
  readonly container: string;
  readonly engine: (installation: string) => Layer.Layer<Engine.Engine, never, Logger>;
  readonly confirm: (plan: Plan) => Effect.Effect<boolean>;
  readonly copied: (copy: Copy) => Effect.Effect<void>;
  readonly left: (where: Left) => Effect.Effect<void>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const containers = yield* SelfContainers;
  const { dataDir } = options;
  const database = `${dataDir}/${Preflight.DATABASE}`;
  const { env } = yield* readSettings(`${dataDir}/launch.json`);
  const backups = env["ALLOCO_BACKUPS_DIR"] ?? "/srv/alloco/backups";
  const stateDir = env["ALLOCO_STATE_DIR"] ?? "/run/alloco";
  const folders: Folders = {
    dataDir,
    volumesDir: env["ALLOCO_VOLUMES_DIR"] ?? "/srv/alloco/volumes",
    managedDir: NodeEngine.managedDirOf(stateDir),
  };
  for (const dir of [folders.volumesDir, stateDir, backups]) {
    if (!(yield* fs.exists(dir))) {
      return yield* Recovery.refuse(`${dir} is not here. Run this command with ${HELPER}.`);
    }
  }
  yield* Recovery.holdUpdater(dataDir);
  yield* refuseUnfinished(dataDir);
  const node = yield* containers.inspect(options.container);
  if (Option.isNone(node))
    return yield* Recovery.refuse(`no container is named ${options.container}`);
  const other = otherNode(node.value, path.resolve(dataDir));
  if (other !== undefined) return yield* Recovery.refuse(other);
  const rows = yield* OfflineStore.read(database, longIds);
  const plan = planOf(rows);
  const none = (outcome: Outcome): Shortened => ({ ...plan, outcome, backup: null, stopped: 0 });
  const { policy, ids, moves, committed, parked, stale } = yield* foundAs(
    folders,
    node.value,
    rows.length > 0,
  );
  const reached: Stage = committed ? "committed" : "parked";
  let stage: Stage = parked ? reached : "untouched";
  const forget = Effect.andThen(
    fs.remove(`${dataDir}/${MAP_FILE}`, { force: true }),
    Preflight.syncDirectory(dataDir),
  );
  const restore = containers
    .start(node.value.id)
    .pipe(
      Effect.andThen(containers.setRestartPolicy(node.value.id, policy)),
      Effect.andThen(forget),
    );
  // Report how to resume if this run or a previous run left the node stopped.
  yield* Effect.addFinalizer(() => leave(stage, restore, options.left));
  if (!committed) {
    if (rows.length === 0) {
      if (stale) yield* forget;
      return none("nothing");
    }
    if (!(yield* options.confirm(plan))) return none("declined");
  }
  const [installation] = yield* OfflineStore.read(database, installationId);
  yield* writeLeftover(dataDir, { policy, ids: committed ? ids : {} });
  stage = reached;
  yield* parkContainer(node.value, {
    pollEvery: Duration.seconds(1),
    stopTimeoutSeconds: 60,
  });
  const shortened = yield* Effect.scoped(
    Effect.gen(function* () {
      yield* Recovery.holdStore(dataDir);
      if (committed) {
        yield* moveFolders(folders, moves);
        return none("moved");
      }
      yield* refuseUnfinished(dataDir);
      const store = yield* Layer.build(Recovery.offlineStore(dataDir));
      // The node's own engine has let go of the networks by now.
      const offline = yield* Layer.build(
        ConsoleBroker.layer({ consoleDir: `${dataDir}/console` }).pipe(
          Layer.provideMerge(options.engine(installation?.id ?? "")),
        ),
      );
      const context = Context.merge(store, offline);
      const recorded = yield* OfflineStore.read(database, AppliedContainers.all);
      const servers = yield* Effect.provideContext(serversOf(recorded), context);
      yield* intend(servers.running).pipe(Effect.provideContext(context));
      // Record planned stops before copying the database so a restore restarts the same servers.
      const dir = env["ALLOCO_SYSTEM_BACKUPS_DIR"] ?? `${backups}/system`;
      const backup = yield* backUp(dataDir, dir);
      yield* options.copied({ backup, dir, installation: installation?.id ?? "" });
      yield* quiesce(servers).pipe(Effect.provideContext(context));
      const { sql } = Context.get(store, WriteDb);
      yield* Recovery.countOffline(dataDir, sql);
      const long = rows.map((row) => row.id);
      const shorts = yield* Effect.forEach(long, (id) => Ids.make(prefixOf(id)), {
        concurrency: 1,
      });
      const map = new Map(long.map((id, i) => [id, shorts[i] ?? id]));
      // Kept until the moves are done: a run stopped after the commit needs it to finish them.
      yield* writeLeftover(dataDir, { policy, ids: Object.fromEntries(map) });
      yield* sql.withTransaction(rewrite(map).pipe(provideSql(sql)));
      stage = "committed";
      yield* moveFolders(folders, map);
      const done: Shortened = {
        ...plan,
        outcome: "shortened",
        backup,
        stopped: servers.running.length,
      };
      return done;
    }),
  );
  stage = "moved";
  yield* restore;
  stage = "over";
  return shortened;
}, Effect.scoped);
