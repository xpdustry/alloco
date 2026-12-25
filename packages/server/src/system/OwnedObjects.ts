import * as ByHand from "@alloco/runtime/engine/ByHand.ts";
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import type { ContainerSummary } from "@alloco/runtime/engine/EngineTypes.ts";
import { type Kind, Label, type Labels } from "@alloco/runtime/engine/Labels.ts";
import { straysOf } from "@alloco/runtime/engine/UnitContainer.ts";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Schema from "effect/Schema";

import * as AppliedContainers from "#catalog/AppliedContainers.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";

import type { Check } from "./HostChecks.ts";

type OwnerTable = "unit" | "operation" | "volume";

interface Owner {
  readonly label: string;
  readonly table: OwnerTable;
}

const OPERATION: Owner = { label: Label.operation, table: "operation" };

/**
 * Maps installation-labeled engine object kinds to their owning DB table. Excludes installation-level
 * objects (gateway/volumes) and ephemeral probe containers (which carry no row ID label).
 */
const OWNERS: ReadonlyMap<string, ReadonlyArray<Owner>> = new Map<Kind, ReadonlyArray<Owner>>([
  ["server", [{ label: Label.unit, table: "unit" }]],
  ["installer", [OPERATION]],
  ["helper", [OPERATION]],
  ["builder", [OPERATION]],
  ["volume", [{ label: Label.volume, table: "volume" }]],
]);

export interface Claimed {
  readonly type: "container" | "volume";
  readonly name: string;
  readonly table: OwnerTable;
  readonly id: string;
}

const claimOf = (type: Claimed["type"], name: string, labels: Labels): Option.Option<Claimed> =>
  Arr.findFirst(OWNERS.get(labels[Label.kind] ?? "") ?? [], (owner) => {
    const id = labels[owner.label];
    return id === undefined ? Option.none() : Option.some({ type, name, table: owner.table, id });
  });

const KnownRow = Schema.Struct({ owner: Schema.String, id: Schema.String });

const ORPHANS_NAMED = 10;

const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? "" : "s"}`;

/** Reports installation-labeled containers/volumes missing from SQLite (advisory only; never auto-removed). */
export const orphanedObjects = (
  orphans: Option.Option<ReadonlyArray<Pick<Claimed, "type" | "name">>>,
): Check => {
  const base = { id: "orphaned-objects", title: "Unknown engine objects" };
  if (Option.isNone(orphans)) {
    return {
      ...base,
      status: "report",
      found: "the engine did not list alloco's containers and volumes",
      effect: "Containers and volumes the database no longer knows cannot be found.",
      fix: "Check again once the engine answers.",
    };
  }
  if (orphans.value.length === 0) {
    return {
      ...base,
      status: "pass",
      found: "every alloco container and volume belongs to something in the database",
      effect: "Nothing alloco made runs or holds disk without the panel showing it.",
      fix: null,
    };
  }
  const containers = Arr.filter(orphans.value, (orphan) => orphan.type === "container").length;
  const volumes = orphans.value.length - containers;
  const names = Arr.map(Arr.take(orphans.value, ORPHANS_NAMED), (orphan) => orphan.name);
  const more = orphans.value.length - names.length;
  return {
    ...base,
    status: "report",
    found: `${Arr.join(
      [
        ...(containers > 0 ? [plural(containers, "container")] : []),
        ...(volumes > 0 ? [plural(volumes, "volume")] : []),
      ],
      " and ",
    )} the database does not know: ${Arr.join(names, ", ")}${more > 0 ? ` and ${more} more` : ""}`,
    effect:
      "alloco neither shows, runs nor removes them: they keep their disk, and a running one its memory and ports.",
    fix: `They are usually left from after the backup a restore-db put back, or from an update that was rolled back. Look at a container with \`ctr -n alloco container info ID\`. Remove one nobody needs with \`${ByHand.removal(["ID"])}\`.`,
  };
};

/** Reports unit-labeled containers that are not the unit's server (`UnitContainer.holdingOf`; advisory only). */
export const strayServers = (strays: Option.Option<ReadonlyArray<ContainerSummary>>): Check => {
  const base = { id: "stray-servers", title: "Servers alloco did not start" };
  if (Option.isNone(strays)) {
    return {
      ...base,
      status: "report",
      found: "the engine did not list alloco's server containers",
      effect: "A copy of a server running beside it cannot be found.",
      fix: "Check again once the engine answers.",
    };
  }
  if (strays.value.length === 0) {
    return {
      ...base,
      status: "pass",
      found: "every server container is the one alloco runs for its server",
      effect: "No copy of a server writes to its volumes beside it.",
      fix: null,
    };
  }
  const named = Arr.map(
    Arr.take(strays.value, ORPHANS_NAMED),
    (container) =>
      `${container.name} (${container.id}, ${container.state}, labelled for ${container.labels[Label.unit] ?? "?"})`,
  );
  const more = strays.value.length - named.length;
  return {
    ...base,
    status: "report",
    found: `${plural(strays.value.length, "container")} carry a server's labels but are not the container alloco runs for it: ${Arr.join(named, ", ")}${more > 0 ? ` and ${more} more` : ""}`,
    effect:
      "alloco neither runs, stops nor removes them, and refuses backups, restores and file jobs on the volumes they mount: a running one may write to them beside the server.",
    fix: `Someone ran a second copy of the server. Look at it with \`ctr -n alloco container info ID\`, then remove it with \`${ByHand.removal(["ID"])}\`. Two listed for one server mean alloco recorded neither as it and acts on neither: remove the one that is not the server.`,
  };
};

export const makeOwnedObjects = Effect.gen(function* () {
  const engine = yield* Engine;
  const readDb = yield* ReadDb;

  const findOrphans = Effect.gen(function* () {
    const containers = yield* engine.listContainers();
    const volumes = yield* engine.listVolumes();
    const recorded = yield* readDb.read(AppliedContainers.all);
    const strays = straysOf(engine.installation, containers, recorded);
    const claimed = Arr.getSomes([
      ...Arr.map(containers, (container) =>
        claimOf("container", `${container.name} (${container.id})`, container.labels),
      ),
      ...Arr.map(volumes, (volume) => claimOf("volume", volume.name, volume.labels)),
    ]);
    if (claimed.length === 0) return { orphans: claimed, strays };
    const ids = Arr.dedupe(Arr.map(claimed, (claim) => claim.id));
    const known = yield* readDb.read(
      ReadSql.use((sql) =>
        sql`
          SELECT 'unit' AS owner, id FROM unit WHERE ${sql.in("id", ids)}
          UNION ALL SELECT 'operation', id FROM operation WHERE ${sql.in("id", ids)}
          UNION ALL SELECT 'volume', id FROM volume WHERE ${sql.in("id", ids)}
        `.pipe(Rows.all(KnownRow)),
      ),
    );
    const rows = new Set(Arr.map(known, (row) => `${row.owner}/${row.id}`));
    const orphans = Arr.sort(
      Arr.filter(claimed, (claim) => !rows.has(`${claim.table}/${claim.id}`)),
      Order.mapInput(Order.String, (claim: Claimed) => claim.name),
    );
    return { orphans, strays };
  }).pipe(
    Effect.map(({ orphans, strays }) => ({
      orphans: Option.some<ReadonlyArray<Claimed>>(orphans),
      strays: Option.some(strays),
    })),
    Effect.catchIf(
      (error) => error._tag !== "EngineOffline",
      () => Effect.succeed({ orphans: Option.none(), strays: Option.none() }),
    ),
  );

  return { findOrphans };
});
