/**
 * The node's logical cores, the servers pinned to each, and the checks a pinning must pass.
 */
// oxlint-disable-next-line effecttsgo/node-builtin-import -- read once, synchronously, as a `Context.Reference` default.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";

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

export interface HostCores {
  readonly count: number;
  /** SMT sibling groups, one per physical core; absent when the node cannot tell or has no SMT. */
  readonly siblings?: ReadonlyArray<ReadonlyArray<number>> | undefined;
}

const SYS_CPU = "/sys/devices/system/cpu";

const siblingsOf = (count: number): HostCores["siblings"] => {
  const groups = new Map<string, ReadonlyArray<number>>();
  for (let core = 0; core < count; core++) {
    let text: string;
    try {
      text = NodeFS.readFileSync(`${SYS_CPU}/cpu${core}/topology/thread_siblings_list`, "utf8");
    } catch {
      return undefined;
    }
    const parsed = CpuSet.parse(text.trim());
    if (!parsed.ok) return undefined;
    groups.set(CpuSet.format(parsed.cores), parsed.cores);
  }
  const all = [...groups.values()];
  return Arr.some(all, (group) => group.length > 1)
    ? [...all].sort((a, b) => (a[0] ?? 0) - (b[0] ?? 0))
    : undefined;
};

/** What the kernel lists, read once: `os.cpus()` names every online core, whatever alloco's own affinity. */
const readHostCores = (): HostCores => {
  const count = Math.max(NodeOS.cpus().length, NodeOS.availableParallelism(), 1);
  return { count, siblings: siblingsOf(count) };
};

export const HostCores = Context.Reference<HostCores>("alloco/catalog/HostCores", {
  defaultValue: readHostCores,
});

/** Refuses pins the node lacks, or a CPU limit more than a whole core per pinned core. */
export const checkPins = (
  pins: Catalog.CpuPins | null,
  cpuMillis: number,
  cores: HostCores,
): Effect.Effect<void, Invalid> => {
  if (pins === null) return Effect.void;
  const outOfRange = Arr.filter(pins, (core) => core >= cores.count);
  const issue = { count: cores.count, outOfRange, pinned: pins.length, cpuMillis };
  if (outOfRange.length > 0) {
    return Effect.fail(
      Invalid.make({
        code: "cpu_pin_out_of_range",
        detail: `The node has cores 0 to ${cores.count - 1}; it has no core ${CpuSet.format(outOfRange)}.`,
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
  const cores = yield* HostCores;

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
          return coreMap(cores, pinners);
        }),
      ),
      (seen) => seen.value,
    );

  return NodeCores.of({ read });
});

/** Every core in order, with the servers pinned to it; more than one running there oversubscribes it. */
const coreMap = (
  cores: HostCores,
  pinners: ReadonlyArray<{
    readonly pins: Catalog.CpuPins;
    readonly pinner: Catalog.CorePinner;
  }>,
): Catalog.NodeCores => ({
  count: cores.count,
  ...(cores.siblings === undefined ? {} : { siblings: cores.siblings }),
  cores: Arr.map(Arr.range(0, cores.count - 1), (core) => {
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
