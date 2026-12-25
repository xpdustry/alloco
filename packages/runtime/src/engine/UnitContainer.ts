/**
 * Names and finds a unit's server container. New containers read
 * `<org>-<project>-<unit>.<unitId>.<tag>` for people reading a list of them; older ones keep
 * `alloco.<installation>.<unitId>` until they are recreated. Unique names do not keep
 * two containers from claiming one unit, so the container the store records for it
 * (`unit.applied_container_id`) is its server. Names decide only when the recorded one is gone (a
 * fresh unit, or a crash before the record), and two named for it are refused, never guessed.
 * Any other container under a server's labels is a stray: reported, never adopted, stopped nor
 * removed.
 */
import * as Crypto from "@alloco/core/crypto/Crypto.ts";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as ByHand from "./ByHand.ts";
import { EngineConflict } from "./EngineErrors.ts";
import type { ContainerSummary, EngineShape } from "./EngineTypes.ts";
import { Label, objectName } from "./Labels.ts";

const CROCKFORD = "0123456789abcdefghjkmnpqrstvwxyz";

/** 4 Crockford digits (20 bits) of the installation ID's SHA-256 to reduce collisions across installations sharing a host. */
export const installationTag = (installation: string): string => {
  const bits = Number.parseInt(Crypto.sha256Hex(installation).slice(0, 5), 16);
  return Arr.join(
    Arr.map([15, 10, 5, 0], (shift) => CROCKFORD[(bits >> shift) & 31] ?? "0"),
    "",
  );
};

/** Caps per part keep the slug component under 63 characters (the unit ID itself carries an underscore). */
const MAX = { organisation: 16, project: 16, unit: 24 } as const;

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

export interface Names {
  readonly organisation: string;
  readonly project: string;
  readonly unit: string;
}

/** `<org>-<project>-<unit>.<unitId>.<tag>`, leaving out parts that slug to nothing. */
export const unitContainerName = (installation: string, unitId: string, names: Names): string => {
  const readable = Arr.join(
    Arr.filter(
      [
        slugOf(names.organisation, MAX.organisation),
        slugOf(names.project, MAX.project),
        slugOf(names.unit, MAX.unit),
      ],
      (part) => part !== "",
    ),
    "-",
  );
  const identity = `${unitId}.${installationTag(installation)}`;
  return readable === "" ? identity : `${readable}.${identity}`;
};

const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;

/** Whether alloco names `unitId`'s server `name`: the legacy name, or a readable one under any (maybe outdated) slugs. */
export const namedFor = (installation: string, unitId: string, name: string): boolean => {
  if (name === objectName(installation, unitId)) return true;
  const identity = `${unitId}.${installationTag(installation)}`;
  return (
    name === identity ||
    (name.endsWith(`.${identity}`) && SLUG.test(name.slice(0, -identity.length - 1)))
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

export const straysOf = <C extends ContainerSummary>(
  installation: string,
  found: ReadonlyArray<C>,
  recorded: Recorded,
): ReadonlyArray<C> => holdingOf(installation, found, recorded).strays;

/** The unit's server container; fails rather than guess between several named for it. */
const findUnitContainer = (engine: EngineShape, unitId: string, recorded: string | null) =>
  Effect.flatMap(
    engine.listContainers({ [Label.unit]: unitId, [Label.kind]: "server" }),
    (found) => {
      const holding = holdingOf(
        engine.installation,
        found,
        new Map(recorded === null ? [] : [[unitId, recorded]]),
      );
      const ambiguous = holding.ambiguous.get(unitId);
      return ambiguous === undefined
        ? Effect.succeed(Option.fromNullishOr(holding.holders.get(unitId)))
        : Effect.fail(
            EngineConflict.make({
              operation: "find the server's container",
              detail: `${Arr.join(
                Arr.map(ambiguous, ({ id, name }) => `${name} (${id})`),
                ", ",
              )} are each named as server ${unitId}'s and alloco recorded neither. Remove the copy: ${ByHand.removal(["ID"])}`,
            }),
          );
    },
  );

/** Inspects the unit's server container; `recorded` is its `applied_container_id`. */
export const inspectUnitContainer = (
  engine: EngineShape,
  unitId: string,
  recorded: string | null,
) =>
  Effect.flatMap(findUnitContainer(engine, unitId, recorded), (found) =>
    Option.match(found, {
      onNone: () => Effect.succeedNone,
      onSome: (holder) =>
        engine
          .inspectContainer(holder.id)
          .pipe(Effect.asSome, Effect.catchTags({ EngineNotFound: () => Effect.succeedNone })),
    }),
  );
