import { Printable } from "@alloco/contract";
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import type { ContainerSummary } from "@alloco/runtime/engine/EngineTypes.ts";
import { type Kind, Label, type Labels } from "@alloco/runtime/engine/Labels.ts";
import { holdingOf } from "@alloco/runtime/engine/UnitContainer.ts";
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

const LIST = { command: "ctr -n alloco containers ls" };

/** Without its label off, containerd starts a removed container again. */
const REMOVE = {
  text: "Look at each one on the host, and remove those that nobody needs. Take off a container's containerd.io/restart.status label first, or containerd starts it again.",
};

const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? "" : "s"}`;

/** Reports installation-labeled containers/volumes missing from SQLite (advisory only; never auto-removed). */
export const orphanedObjects = (
  orphans: Option.Option<ReadonlyArray<Pick<Claimed, "type" | "name">>>,
): Check => {
  const base = { id: "orphaned-objects", title: "Unknown containers and volumes" };
  if (Option.isNone(orphans)) {
    return {
      ...base,
      status: "report",
      title: "Containers and volumes could not be listed",
      found: "the engine did not list Alloco's containers and volumes",
      effect: "Containers and volumes the database no longer knows cannot be found.",
      fix: [{ text: "Check again once the engine answers." }],
    };
  }
  if (orphans.value.length === 0) {
    return {
      ...base,
      status: "pass",
      found: "every Alloco container and volume belongs to something in the database",
      effect: "Nothing Alloco made runs or holds disk without the panel showing it.",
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
    effect: "They keep their disk, memory and ports. Alloco does not touch them.",
    fix: [
      { text: "They are usually left over from a restored backup or a rolled back update." },
      ...(containers === 0
        ? [{ text: "Look at each volume on the host, and remove those that nobody needs." }]
        : [REMOVE, LIST]),
    ],
  };
};

/** A container that is not its server's, beside the one that is, if Alloco knows it. */
export interface Stray {
  readonly copy: ContainerSummary;
  readonly server: ContainerSummary | null;
}

const serverOf = ({ labels }: ContainerSummary) =>
  labels[Label.unitName] ?? labels[Label.unit] ?? "a server";

const whichToStop = ({ copy, server }: Stray) => {
  const verb = copy.state === "exited" || copy.state === "created" ? "Remove" : "Stop";
  const which = `${Printable.escape(copy.name)} (container ${copy.id})`;
  const unit = Printable.escape(serverOf(copy));
  return server === null
    ? `${verb} ${which}, unless it is the one you want to keep: Alloco does not know which container is the server ${unit}.`
    : `${verb} ${which} and keep container ${server.id}, which is the server ${unit}.`;
};

/** Reports unit-labeled containers that are not the unit's server (`UnitContainer.holdingOf`; advisory only). */
export const strayServers = (strays: Option.Option<ReadonlyArray<Stray>>): Check => {
  const base = { id: "stray-servers", title: "Copies of servers" };
  if (Option.isNone(strays)) {
    return {
      ...base,
      status: "report",
      title: "Server containers could not be listed",
      found: "the engine did not list Alloco's server containers",
      effect: "A copy of a server running beside it cannot be found.",
      fix: [{ text: "Check again once the engine answers." }],
    };
  }
  if (strays.value.length === 0) {
    return {
      ...base,
      status: "pass",
      found: "every server container is the one Alloco runs for its server",
      effect: "No copy of a server writes to its volumes beside it.",
      fix: null,
    };
  }
  const shown = Arr.take(strays.value, ORPHANS_NAMED);
  const named = Arr.map(
    shown,
    ({ copy }) => `${copy.name}, a copy of ${serverOf(copy)} (${copy.state})`,
  );
  const more = strays.value.length - named.length;
  return {
    ...base,
    status: "degraded",
    title: "Someone started a second copy of a server",
    found: `A second copy can damage the server's files. Alloco did not start ${Arr.join(named, "; ")}${more > 0 ? `, and ${more} more` : ""}.`,
    effect: "Backups, restores and file changes are refused on the volumes they use.",
    fix: [
      ...Arr.map(shown, (stray) => ({ text: whichToStop(stray) })),
      ...(more > 0 ? [{ text: `And ${more} more.` }] : []),
      {
        text: "To remove a container, take off its containerd.io/restart.status label first, or containerd starts it again. This lists them:",
      },
      LIST,
    ],
  };
};

export const makeOwnedObjects = Effect.gen(function* () {
  const engine = yield* Engine;
  const readDb = yield* ReadDb;

  const findOrphans = Effect.gen(function* () {
    const containers = yield* engine.listContainers();
    const volumes = yield* engine.listVolumes();
    const recorded = yield* readDb.read(AppliedContainers.all);
    const holding = holdingOf(engine.installation, containers, recorded);
    const strays = Arr.map(holding.strays, (copy): Stray => ({
      copy,
      server: holding.holders.get(copy.labels[Label.unit] ?? "") ?? null,
    }));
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
