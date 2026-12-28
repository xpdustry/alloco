/**
 * Access policy for managed paths inside Files.
 *
 * A managed path belongs to unit configuration, not volume data:
 * - Reading a file that fills names in requires revealing secrets, `secrets.manage`, on its unit
 *   (Files does not know which variables were secrets at last start). Reading one that fills none
 *   requires `settings.read` on the unit.
 * - Modifying a managed path (or an ancestor directory) requires `settings.write` on the unit;
 *   moving it requires reading and changing it both, so rendered secrets cannot be renamed to a
 *   readable path.
 * - Archives exclude managed paths and extractions leave them untouched, matching backups/restores.
 */
import { Access, Ids } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { Forbidden } from "#access/AccessErrors.ts";
import type { Check } from "#access/AccessPolicy.ts";
import type { Viewer } from "#access/Authorizer.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";

import { managedPathsIn } from "../ManagedFilePlacement.ts";
import { fillsValues } from "../Templates.ts";
import { isBelow, longestPrefix, relativeTo } from "../VolumePaths.ts";
import type { Located, Use } from "./PathAccess.ts";

interface Owner {
  readonly unit: Ids.UnitId;
  readonly name: string;
  /** Whether its template fills any name in. */
  readonly fills: boolean;
  /** Whether what alloco last wrote for it holds a secret (`rendered_secret`). */
  readonly secret: boolean;
}

export interface ManagedPath {
  readonly relPath: string;
  /** Empty while alloco still needs to redact a dropped secret file that no unit manages. */
  readonly owners: ReadonlyArray<Owner>;
  /**
   * A dropped secret file waits here to be blanked (`file_redaction`), even if a file was declared
   * at the path since: its old bytes are there until the blanking or the next render lands.
   */
  readonly pending: boolean;
}

const PlaceRow = Schema.Struct({
  unit_id: Ids.UnitId,
  unit_name: Schema.String,
  volume_id: Ids.VolumeId,
  mount: Schema.String,
  read_only: Schema.Literals([0, 1]),
});
const PendingRow = Schema.Struct({ rel_path: Schema.String });
const FileRow = Schema.Struct({
  unit_id: Ids.UnitId,
  target: Schema.String,
  rendered_secret: Schema.Literals([0, 1]),
  content: Schema.String,
});

/** Lists every managed path in `volume` within the caller's snapshot, with its owning units. */
export const managedIn = Effect.fn("Files.managedIn")(function* (volume: Ids.VolumeId) {
  const sql = yield* ReadSql;
  const paths = yield* managedPathsIn(volume);
  const mounts = yield* sql`
    SELECT m.unit_id, u.name AS unit_name, m.volume_id, m.target AS mount, m.read_only
    FROM mount m
    JOIN unit u ON u.id = m.unit_id AND u.deleted_at IS NULL
    JOIN volume v ON v.id = m.volume_id AND v.deleted_at IS NULL
    WHERE m.unit_id IN (SELECT unit_id FROM mount WHERE volume_id = ${volume})
  `.pipe(Rows.all(PlaceRow));
  const files = yield* sql`
    SELECT f.unit_id, f.target, f.rendered_secret, f.content FROM managed_file f
    WHERE f.kind = 'text' AND f.unit_id IN (SELECT unit_id FROM mount WHERE volume_id = ${volume})
  `.pipe(Rows.all(FileRow));
  const pending = yield* sql`
    SELECT rel_path FROM file_redaction WHERE volume_id = ${volume}
  `.pipe(Rows.all(PendingRow));
  const waiting = new Set(Arr.map(pending, (row) => row.rel_path));
  const owners = new Map<string, Array<Owner>>();
  for (const file of files) {
    const own = Arr.filter(mounts, (mount) => mount.unit_id === file.unit_id);
    const mount = longestPrefix(own, file.target, (row) => row.mount);
    if (mount === undefined || mount.volume_id !== volume || mount.read_only === 1) continue;
    const relPath = relativeTo(file.target, mount.mount);
    const found = owners.get(relPath) ?? [];
    found.push({
      unit: file.unit_id,
      name: mount.unit_name,
      fills: fillsValues(file.content),
      secret: file.rendered_secret === 1,
    });
    owners.set(relPath, found);
  }
  return Arr.map(Arr.dedupe([...paths, ...owners.keys()]).toSorted(), (relPath): ManagedPath => ({
    relPath,
    owners: owners.get(relPath) ?? [],
    pending: waiting.has(relPath),
  }));
});

/** Whether the managed file at `located` holds a secret alloco rendered into it. */
export const holdsSecret = (paths: ReadonlyArray<ManagedPath>, located: Located) =>
  Arr.some(
    paths,
    (managed) =>
      managed.relPath === located.relPath &&
      (managed.pending || Arr.some(managed.owners, (owner) => owner.secret)),
  );

/**
 * What alloco last wrote there may hold a secret: a template's rendering, or one whose
 * template stopped filling names in and that no start has written over yet.
 */
const revealsSecret = (owner: Owner) => owner.fills || owner.secret;

const atOrBelow = (paths: ReadonlyArray<ManagedPath>, relPath: string) =>
  Arr.filter(
    paths,
    (managed) => relPath === "" || managed.relPath === relPath || isBelow(managed.relPath, relPath),
  );

const revealOf = (owner: Owner): Check => ({
  action: revealsSecret(owner) ? "secret.reveal" : "config.read",
  targets: { scope: Access.unitScope(owner.unit) },
});

const changeOf = (owner: Owner): Check => ({
  action: "config.write",
  targets: { scope: Access.unitScope(owner.unit) },
});

/** Returns whether `viewer` may read `managed`; always false while it waits to be blanked. */
export const mayReveal = Effect.fn("Files.mayReveal")(function* (
  viewer: Viewer,
  managed: ManagedPath,
) {
  if (managed.owners.length === 0 || managed.pending) return false;
  const decided = yield* Effect.forEach(managed.owners, (owner) => viewer.decide(revealOf(owner)), {
    concurrency: 1,
  });
  return Arr.every(decided, (decision) => decision.status === "allow");
});

const shownOf = (located: Located, relPath: string) => {
  if (relPath === located.relPath) return located.path;
  const below = located.relPath === "" ? relPath : relativeTo(relPath, located.relPath);
  return `${located.path === "/" ? "" : located.path}/${below}`;
};

const needs = (use: Use, owner: Owner): ReadonlyArray<Check> => {
  switch (use) {
    case "read":
      return [revealOf(owner)];
    case "change":
      return [changeOf(owner)];
    case "move":
      return [changeOf(owner), revealOf(owner)];
    case "contents":
      return [];
  }
};

const reasonOf = (use: Use, owner: Owner, at: string, held: string) => {
  const what =
    at === held ? `${at} is managed by alloco` : `${at} contains the managed file ${held}`;
  switch (use) {
    case "read":
      return revealsSecret(owner)
        ? `${what}. Opening it requires permission to reveal ${owner.name}'s secrets.`
        : `${what}. Opening it requires permission to read ${owner.name}'s settings.`;
    case "move":
      return `${what}. Moving it requires permission to read this managed file and edit ${owner.name}'s settings.`;
    case "change":
    case "contents":
      return `${what}. Changing it requires permission to edit ${owner.name}'s settings.`;
  }
};

/**
 * Refuses `use` on `located` unless `viewer` satisfies the policy for every affected managed path:
 * the path itself for reads, and the path plus descendants for changes or moves.
 */
export const require = Effect.fn("Files.requireManaged")(function* (
  viewer: Viewer,
  located: Located,
  use: Use,
  paths: ReadonlyArray<ManagedPath>,
) {
  if (use === "contents") return;
  const touched =
    use === "read"
      ? Arr.filter(paths, (managed) => managed.relPath === located.relPath)
      : atOrBelow(paths, located.relPath);
  for (const managed of touched) {
    const held = shownOf(located, managed.relPath);
    // Nobody reads or moves what waits to be blanked; once a server manages the path again,
    // changing it takes what changing a managed file takes.
    if (managed.owners.length === 0 || (managed.pending && use !== "change")) {
      return yield* Forbidden.make({
        action: use === "read" ? "secret.reveal" : "config.write",
        reason: `alloco is redacting ${held}. Try again shortly.`,
        missing: [],
      });
    }
    for (const owner of managed.owners) {
      for (const check of needs(use, owner)) {
        const decision = yield* viewer.decide(check);
        if (decision.status === "allow") continue;
        return yield* Forbidden.make({
          action: check.action,
          reason: reasonOf(use, owner, located.path, held),
          missing: decision.missing,
        });
      }
    }
  }
});

export const guard = (viewer: Viewer, located: Located, use: Use) =>
  Effect.flatMap(managedIn(located.volume.id), (paths) => require(viewer, located, use, paths));
