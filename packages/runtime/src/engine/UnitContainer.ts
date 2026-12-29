/**
 * Names and finds a unit's server container. Unique names do not keep two containers from claiming
 * one unit, so the container the store recorded for it (`unit.applied_container_id`) is its server.
 * Names decide only when that one is gone, and two named for the unit are refused, never guessed.
 */
import * as Crypto from "@alloco/core/crypto/Crypto.ts";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as ByHand from "./ByHand.ts";
import { EngineConflict } from "./EngineErrors.ts";
import {
  ContainerId,
  type ContainerInspect,
  type ContainerSummary,
  type EngineShape,
} from "./EngineTypes.ts";
import { Label, type Labels } from "./Labels.ts";

const CROCKFORD = "0123456789abcdefghjkmnpqrstvwxyz";

/** 4 Crockford digits of the installation ID's hash: other installations can share the host. */
export const installationTag = (installation: string): string => {
  const bits = Number.parseInt(Crypto.sha256Hex(installation).slice(0, 5), 16);
  return [15, 10, 5, 0].map((shift) => CROCKFORD[(bits >> shift) & 31]).join("");
};

/** Lowercase ASCII letters and digits joined by single dashes; accents fold, anything else is a dash. */
export const slugOf = (text: string, max: number): string =>
  text
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+/u, "")
    .slice(0, max)
    .replace(/-+$/u, "");

const identityOf = (installation: string, unitId: string) =>
  `${unitId}.${installationTag(installation)}`;

/** `<org>-<project>-<unit>.<unitId>.<tag>`, for people reading a list of containers. */
export const unitContainerName = (
  installation: string,
  unitId: string,
  names: { readonly organisation: string; readonly project: string; readonly unit: string },
): string => {
  // Together shorter than the 63 characters of a DNS label.
  const slugs = [slugOf(names.organisation, 16), slugOf(names.project, 16), slugOf(names.unit, 24)];
  const readable = slugs.filter((slug) => slug !== "").join("-");
  return [...(readable === "" ? [] : [readable]), identityOf(installation, unitId)].join(".");
};

/** Whether alloco names `unitId`'s server `name`, under any slugs: they may be outdated. */
export const namedFor = (installation: string, unitId: string, name: string): boolean => {
  const identity = identityOf(installation, unitId);
  const slug = name.slice(0, -identity.length - 1);
  return (
    name === identity ||
    (name === `${slug}.${identity}` && /^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(slug))
  );
};

/** Each unit's recorded container ID (`unit.applied_container_id`). */
export type Recorded = ReadonlyMap<string, string>;

export interface Holding<C extends ContainerSummary> {
  readonly holders: ReadonlyMap<string, C>;
  /** Units without a present recorded container that several containers are named for. */
  readonly ambiguous: ReadonlyMap<string, ReadonlyArray<C>>;
  /** Server-labelled containers holding no unit, the ambiguous ones included. */
  readonly strays: ReadonlyArray<C>;
}

/** Picks each unit's server among `found`: the recorded one, else the only one named for it. */
export const holdingOf = <C extends ContainerSummary>(
  installation: string,
  found: ReadonlyArray<C>,
  recorded: Recorded,
): Holding<C> => {
  const servers = Arr.filter(
    found,
    (container) =>
      container.labels[Label.kind] === "server" && container.labels[Label.unit] !== undefined,
  );
  const byUnit = Arr.groupBy(servers, (container) => container.labels[Label.unit] ?? "");
  const holders = new Map<string, C>();
  const ambiguous = new Map<string, ReadonlyArray<C>>();
  for (const [unitId, own] of Object.entries(byUnit)) {
    const pinned = own.find((container) => container.id === recorded.get(unitId));
    const named = own.filter((container) => namedFor(installation, unitId, container.name));
    const [only, ...more] = pinned === undefined ? named : [pinned];
    if (only !== undefined && more.length === 0) holders.set(unitId, only);
    else if (only !== undefined) ambiguous.set(unitId, named);
  }
  const held = new Set<C>(holders.values());
  return { holders, ambiguous, strays: Arr.filter(servers, (container) => !held.has(container)) };
};

const isServerOf = (unitId: string, labels: Labels) =>
  labels[Label.unit] === unitId && labels[Label.kind] === "server";

const inspectIfThere = (engine: EngineShape, id: ContainerId) =>
  engine
    .inspectContainer(id)
    .pipe(Effect.asSome, Effect.catchTags({ EngineNotFound: () => Effect.succeedNone }));

/** Inspects the unit's server container; `recorded` is its `applied_container_id`. */
export const inspectUnitContainer = Effect.fn("UnitContainer.inspect")(function* (
  engine: EngineShape,
  unitId: string,
  recorded: string | null,
) {
  // The recorded one is the holder whatever else is there. A list reads every container on the node.
  if (recorded !== null) {
    const pinned = yield* inspectIfThere(engine, ContainerId.make(recorded));
    if (Option.exists(pinned, ({ labels }) => isServerOf(unitId, labels))) return pinned;
  }
  const found = yield* engine.listContainers({ [Label.unit]: unitId, [Label.kind]: "server" });
  const known: Recorded = new Map(recorded === null ? [] : [[unitId, recorded]]);
  const { holders, ambiguous } = holdingOf(engine.installation, found, known);
  const named = ambiguous.get(unitId);
  if (named !== undefined) {
    const copies = named.map(({ id, name }) => `${name} (${id})`).join(", ");
    return yield* EngineConflict.make({
      operation: "find the server's container",
      detail: `${copies} are each named as server ${unitId}'s and alloco recorded neither. Remove the copy: ${ByHand.removal(["ID"])}`,
    });
  }
  const holder = holders.get(unitId);
  if (holder === undefined) return Option.none<ContainerInspect>();
  return yield* inspectIfThere(engine, holder.id);
});
