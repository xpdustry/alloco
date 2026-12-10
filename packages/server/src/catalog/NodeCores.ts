/**
 * The node's logical cores, the servers pinned to each, and the checks a pinning must pass.
 */
// oxlint-disable-next-line effecttsgo/node-builtin-import -- small sysfs and cgroup files, read synchronously by the `Context.Reference` default.
import * as NodeFS from "node:fs";

import { Access, Catalog, Ids } from "@alloco/contract";
import { CpuSet } from "@alloco/contract/pure";
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { SqlClient } from "effect/sql";

import { Authorizer, type ReadFailure } from "#access/Authorizer.ts";
import { Forbidden } from "#access/Errors.ts";
import type { Principal } from "#access/PrincipalLoader.ts";
import { Invalid } from "#store/Errors.ts";
import * as Rows from "#store/Rows.ts";

export interface CoreSet {
  /** The cores alloco may pin to, ascending: online, and within the node's root cpuset. IDs may skip (`0-1,3`). */
  readonly usable: ReadonlyArray<number>;
  /** SMT sibling groups among `usable`, one per physical core; absent when the node cannot tell or has no SMT. */
  readonly siblings?: ReadonlyArray<ReadonlyArray<number>> | undefined;
}

export interface UsableCores {
  /** `CoreSet["usable"]`; empty until the node's cores were first read. */
  readonly cores: CoreSet["usable"];
  /** `false` when the node's cores could not be read just now: `cores` are the last read that could. */
  readonly fresh: boolean;
}

/** Read now each time: a VM or a cgroup may take cores away while alloco runs. */
export interface HostCores {
  /** From two small files: what a start or an edit checks pins against. */
  readonly usable: Effect.Effect<UsableCores>;
  /** The usable cores with their SMT siblings, one more file per core: for the core map. */
  readonly topology: Effect.Effect<CoreSet>;
}

const readText = (path: string) => {
  try {
    return NodeFS.readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
};

const readList = (path: string) => {
  const text = readText(path)?.trim();
  if (text === undefined || text === "") return undefined;
  const parsed = CpuSet.parseList(text);
  return parsed.ok ? parsed.cores : undefined;
};

/** `online` within `effective`, as the kernel lets alloco's containers use them; `online` when they share none. */
export const usableOf = (
  online: ReadonlyArray<number>,
  effective: ReadonlyArray<number> | undefined,
): ReadonlyArray<number> => {
  if (effective === undefined) return online;
  const within = new Set(effective);
  const both = Arr.filter(online, (core) => within.has(core));
  return both.length > 0 ? both : online;
};

/** Groups `usable` by `listed(core)` (a `thread_siblings_list`); a core the kernel lists nothing for stands alone. */
export const siblingsOf = (
  usable: ReadonlyArray<number>,
  listed: (core: number) => ReadonlyArray<number> | undefined,
): CoreSet["siblings"] => {
  const inside = new Set(usable);
  const placed = new Set<number>();
  const all: Array<ReadonlyArray<number>> = [];
  for (const core of usable) {
    if (placed.has(core)) continue;
    const group = Arr.filter(
      CpuSet.normalize([core, ...(listed(core) ?? [])]),
      (each) => inside.has(each) && !placed.has(each),
    );
    for (const each of group) placed.add(each);
    all.push(group);
  }
  return Arr.some(all, (group) => group.length > 1)
    ? [...all].sort((a, b) => (a[0] ?? 0) - (b[0] ?? 0))
    : undefined;
};

/**
 * Reads the cores under `root` (`/` on a node; a fake tree in tests). The cpuset is the cgroup
 * root's, not alloco's own: game containers run under dockerd's cgroups, so a cpuset that confines
 * alloco alone (`AllowedCPUs=` on its service) does not confine them, while the root's (what a VPS
 * or LXC host delegates) confines both.
 */
export const sysfsCores = (root: string): HostCores => {
  const sysCpu = `${root}/sys/devices/system/cpu`;
  let last: CoreSet["usable"] = [];
  const usable = Effect.sync((): UsableCores => {
    const online = readList(`${sysCpu}/online`);
    if (online === undefined) return { cores: last, fresh: false };
    last = usableOf(online, readList(`${root}/sys/fs/cgroup/cpuset.cpus.effective`));
    return { cores: last, fresh: true };
  });
  return {
    usable,
    topology: Effect.map(usable, ({ cores }) => ({
      usable: cores,
      siblings: siblingsOf(cores, (core) =>
        readList(`${sysCpu}/cpu${core}/topology/thread_siblings_list`),
      ),
    })),
  };
};

/** Cores read from `now()`, as tests and the fake node declare them; `fresh()` says whether that read worked. */
export const declaredCores = (
  now: () => CoreSet,
  fresh: () => boolean = () => true,
): HostCores => ({
  usable: Effect.sync(() => ({ cores: now().usable, fresh: fresh() })),
  topology: Effect.sync(now),
});

/** Cores that never change. */
export const fixedCores = (cores: CoreSet): HostCores => declaredCores(() => cores);

export const HostCores = Context.Reference<HostCores>("alloco/catalog/HostCores", {
  defaultValue: () => sysfsCores(""),
});

/** The pins `cores` lacks. */
export const missingPins = (pins: Catalog.CpuPins, cores: CoreSet) => {
  const usable = new Set(cores.usable);
  return Arr.filter(pins, (core) => !usable.has(core));
};

/**
 * Refuses pins the node lacks (unless `ranged` is off, for pins that did not change), or a CPU
 * limit more than a whole core per pinned core.
 */
export const checkPins = (
  pins: Catalog.CpuPins | null,
  cpuMillis: number,
  cores: CoreSet,
  ranged = true,
): Effect.Effect<void, Invalid> => {
  if (pins === null) return Effect.void;
  const outOfRange = ranged ? missingPins(pins, cores) : [];
  const usable = CpuSet.format(cores.usable);
  const issue = {
    count: cores.usable.length,
    usable,
    outOfRange,
    pinned: pins.length,
    cpuMillis,
  };
  if (outOfRange.length > 0) {
    return Effect.fail(
      Invalid.make({
        code: "cpu_pin_out_of_range",
        detail: `The node offers cores ${usable}; it has no core ${CpuSet.format(outOfRange)}.`,
        cores: issue,
      }),
    );
  }
  if (cpuMillis > pins.length * 1000) {
    return Effect.fail(
      Invalid.make({
        code: "cpu_limit_exceeds_pins",
        detail: `A CPU limit of ${cpuMillis} millicores needs at least ${Math.ceil(cpuMillis / 1000)} cores; ${pins.length} ${pins.length === 1 ? "is" : "are"} pinned. Pin more cores or lower the limit.`,
        cores: issue,
      }),
    );
  }
  return Effect.void;
};

const PinnedRow = Schema.Struct({
  id: Ids.UnitId,
  name: Schema.String,
  project_id: Ids.ProjectId,
  project_name: Schema.String,
  cpu_pins_json: Schema.fromJsonString(Catalog.CpuPins),
  cpu_millis: Schema.Int,
  running: Schema.Literals([0, 1]),
});

interface Shape {
  /** For any member of the node: servers the caller cannot see are `hidden`. */
  readonly read: (principal: Principal) => Effect.Effect<Catalog.NodeCores, ReadFailure<Forbidden>>;
}

export class NodeCores extends Context.Service<NodeCores, Shape>()("alloco/catalog/NodeCores") {}

const make = Effect.gen(function* () {
  const authorizer = yield* Authorizer;
  const host = yield* HostCores;

  const pinned = SqlClient.SqlClient.use(
    (sql) => sql`
      SELECT u.id, u.name, u.project_id, p.name AS project_name, u.cpu_pins_json,
        json_extract(u.limits_json, '$.cpuMillis') AS cpu_millis,
        u.observed_unconfirmed = 0 AND coalesce(u.observed_state IN ('starting', 'running'), 0)
          AS running
      FROM unit u JOIN project p ON p.id = u.project_id AND p.deleted_at IS NULL
      WHERE u.deleted_at IS NULL AND u.cpu_pins_json IS NOT NULL
      ORDER BY u.name, u.id
    `,
  ).pipe(Rows.all(PinnedRow));

  const read: Shape["read"] = (principal) =>
    Effect.map(
      authorizer.read(principal, (viewer) =>
        Effect.gen(function* () {
          const seen = viewer.organisationsSeen;
          if (seen !== "all" && seen.size === 0) {
            return yield* Forbidden.make({
              action: "node.cores.read",
              reason: "Only members of this node read its cores.",
              missing: [],
            });
          }
          const rows = yield* pinned;
          const pinners = yield* Effect.forEach(
            rows,
            (row) =>
              Effect.map(viewer.reach(Access.unitScope(row.id)), (reach) => ({
                pins: row.cpu_pins_json,
                pinner:
                  reach === "none"
                    ? ({ kind: "hidden", running: row.running === 1 } as const)
                    : ({
                        kind: "unit",
                        unitId: row.id,
                        name: row.name,
                        projectId: row.project_id,
                        projectName: row.project_name,
                        running: row.running === 1,
                        cpuMillis: row.cpu_millis,
                      } as const),
              })),
            { concurrency: 1 },
          );
          const cores = yield* host.topology;
          return coreMap(cores, listed(pinners));
        }),
      ),
      (seen) => seen.value,
    );

  return NodeCores.of({ read });
});

/**
 * Visible servers first, by name; then hidden ones, running first and otherwise in no order a
 * caller could steer: sorted among the visible, a hidden server's place would tell its name apart
 * from a name the caller picks.
 */
const listed = <P extends { readonly pinner: Catalog.CorePinner }>(
  pinners: ReadonlyArray<P>,
): ReadonlyArray<P> => {
  const hidden = (running: boolean) =>
    Arr.filter(pinners, ({ pinner }) => pinner.kind === "hidden" && pinner.running === running);
  return [
    ...Arr.filter(pinners, ({ pinner }) => pinner.kind === "unit"),
    ...hidden(true),
    ...hidden(false),
  ];
};

/** Every usable core in order, with the servers pinned to it; more than one running there oversubscribes it. */
const coreMap = (
  cores: CoreSet,
  pinners: ReadonlyArray<{
    readonly pins: Catalog.CpuPins;
    readonly pinner: Catalog.CorePinner;
  }>,
): Catalog.NodeCores => ({
  count: cores.usable.length,
  ...(cores.siblings === undefined ? {} : { siblings: cores.siblings }),
  cores: Arr.map(cores.usable, (core) => {
    const pinned = Arr.filterMap(pinners, (each) =>
      each.pins.includes(core) ? Result.succeed(each.pinner) : Result.failVoid,
    );
    return {
      core,
      pinned,
      oversubscribed: Arr.filter(pinned, (pinner) => pinner.running).length > 1,
    };
  }),
});

export const layer = Layer.effect(NodeCores, make);
