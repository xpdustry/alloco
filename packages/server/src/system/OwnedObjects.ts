/** The installation's containers and volumes that nothing in the database accounts for. */
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import type { ContainerSummary } from "@alloco/runtime/engine/EngineTypes.ts";
import { type Kind, Label, type Labels } from "@alloco/runtime/engine/Labels.ts";
import { holdingOf } from "@alloco/runtime/engine/UnitContainer.ts";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

import * as AppliedContainers from "#catalog/AppliedContainers.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";

/** The label with the ID of the row each kind belongs to. The gateway's belong to the node. */
const OWNERS: Partial<Record<Kind, string>> = {
  server: Label.unit,
  installer: Label.operation,
  helper: Label.operation,
  builder: Label.operation,
  volume: Label.volume,
};
const ownerOf = (labels: Labels) => {
  const label = Object.entries(OWNERS).find(([kind]) => kind === labels[Label.kind])?.[1];
  return label === undefined ? undefined : labels[label];
};

interface Orphan {
  readonly type: "container" | "volume";
  /** A container's ID, which is what `ctr` takes. */
  readonly id: string;
  readonly name: string;
  /** `null` for a volume. */
  readonly state: ContainerSummary["state"] | null;
}

/** A server's container beside the one Alloco runs, or beside another that may be it. */
interface Stray {
  readonly copy: ContainerSummary;
  /** The server's own container, if Alloco can tell. */
  readonly server: ContainerSummary | undefined;
}

const KnownRow = Schema.Struct({ id: Schema.String });

/** Lists the engine's objects before the database's rows, which are written first. */
export const find = Effect.gen(function* () {
  const engine = yield* Engine;
  const readDb = yield* ReadDb;
  const containers = yield* engine.listContainers();
  const volumes = yield* engine.listVolumes();
  const owners = Arr.filter(
    Arr.map([...containers, ...volumes], ({ labels }) => ownerOf(labels)),
    Predicate.isNotUndefined,
  );
  const { recorded, known } = yield* readDb.read(
    Effect.gen(function* () {
      const sql = yield* ReadSql;
      const isOwner = sql.in("id", Arr.dedupe(owners));
      const rows = yield* sql`
        SELECT id FROM unit WHERE ${isOwner} UNION ALL SELECT id FROM operation WHERE ${isOwner}
        UNION ALL SELECT id FROM volume WHERE ${isOwner}
      `.pipe(Rows.all(KnownRow));
      return {
        recorded: yield* AppliedContainers.all,
        known: new Set(Arr.map(rows, ({ id }) => id)),
      };
    }),
  );
  const isUnknown = ({ labels }: { readonly labels: Labels }) => {
    const owner = ownerOf(labels);
    return owner !== undefined && !known.has(owner);
  };
  const orphans: ReadonlyArray<Orphan> = [
    ...Arr.map(Arr.filter(containers, isUnknown), ({ id, name, state }) => ({
      type: "container" as const,
      id,
      name,
      state,
    })),
    ...Arr.map(Arr.filter(volumes, isUnknown), ({ name }) => ({
      type: "volume" as const,
      id: name,
      name,
      state: null,
    })),
  ];
  const { holders, strays } = holdingOf(engine.installation, containers, recorded);
  return {
    orphans,
    strays: Arr.flatMap(strays, (copy): ReadonlyArray<Stray> => {
      const unit = copy.labels[Label.unit] ?? "";
      return known.has(unit) ? [{ copy, server: holders.get(unit) }] : [];
    }),
  };
});

export type Found = Effect.Success<typeof find>;
