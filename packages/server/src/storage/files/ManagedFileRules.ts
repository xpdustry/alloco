/**
 * Who may touch a managed file through Files. It belongs to its unit's configuration:
 * - Reading takes reading the unit's settings, or revealing its secrets if any name is filled in.
 * - Changing it, or a folder above it, takes changing the settings. Moving it takes both, so that a
 *   secret cannot be renamed to where more people may read it.
 */
import { Access } from "@alloco/contract";
import * as Effect from "effect/Effect";

import { Forbidden } from "#access/AccessErrors.ts";
import type { Check, Viewer } from "#access/Authorizer.ts";

import { managedIn, type ManagedPath, type Place } from "../ManagedFilePlacement.ts";
import { fillsValues } from "../Templates.ts";
import { isBelow } from "../VolumePaths.ts";
import type { Located, Use } from "./PathAccess.ts";

export const holdsSecret = ({ owners, pending }: ManagedPath) =>
  pending || owners.some((owner) => owner.renderedSecret);

const targetOf = ({ unitId }: Place) => ({ scope: Access.unitScope(unitId) });

/** The template may name a secret now, or have named one at the last start. */
const mayHoldSecret = (owner: Place) => owner.renderedSecret || fillsValues(owner.content);

const revealOf = (owner: Place): Check => ({
  action: mayHoldSecret(owner) ? "secret.reveal" : "config.read",
  targets: targetOf(owner),
});

export const mayReveal = Effect.fn("Files.mayReveal")(function* (
  viewer: Viewer,
  { owners, pending }: ManagedPath,
) {
  if (pending) return false;
  for (const owner of owners) {
    if ((yield* viewer.decide(revealOf(owner))).status !== "allow") return false;
  }
  return true;
});

const needsOf = (use: Use, owner: Place): ReadonlyArray<Check> => {
  const change: Check = { action: "config.write", targets: targetOf(owner) };
  switch (use) {
    case "read":
      return [revealOf(owner)];
    case "change":
      return [change];
    case "move":
      return [change, revealOf(owner)];
    case "contents":
      return [];
  }
};

const permissionOf = (use: Use, owner: Place) => {
  const { unitName } = owner;
  if (use === "move") {
    return `Moving it requires permission to read this managed file and edit ${unitName}'s settings.`;
  }
  if (use !== "read") return `Changing it requires permission to edit ${unitName}'s settings.`;
  return mayHoldSecret(owner)
    ? `Opening it requires permission to reveal ${unitName}'s secrets.`
    : `Opening it requires permission to read ${unitName}'s settings.`;
};

/** The managed file itself, or for a change every managed file below its path. */
const isTouched = ({ relPath }: ManagedPath, at: string, use: Use) =>
  relPath === at || (use !== "read" && (at === "" || isBelow(relPath, at)));

/** Refuses `use` of `located` unless `viewer` may use every managed file there, or below it. */
export const require = Effect.fn("Files.requireManaged")(function* (
  viewer: Viewer,
  { path, relPath }: Located,
  use: Use,
  paths: ReadonlyArray<ManagedPath>,
) {
  if (use === "contents") return;
  for (const managed of paths.filter((managed) => isTouched(managed, relPath, use))) {
    const isHere = managed.relPath === relPath;
    const below = relPath === "" ? `/${managed.relPath}` : managed.relPath.slice(relPath.length);
    const shown = `${path}${below}`;
    // Once a server manages the path again, saving over the old secret is as good as redacting it.
    if (managed.pending && (managed.owners.length === 0 || use !== "change")) {
      return yield* Forbidden.make({
        action: use === "read" ? "secret.reveal" : "config.write",
        reason: `alloco is redacting ${shown}. Try again shortly.`,
        missing: [],
      });
    }
    const what = isHere
      ? `${path} is managed by alloco`
      : `${path} contains the managed file ${shown}`;
    const needs = managed.owners.flatMap((owner) =>
      needsOf(use, owner).map((check) => ({ check, owner })),
    );
    for (const { check, owner } of needs) {
      const decision = yield* viewer.decide(check);
      if (decision.status === "allow") continue;
      return yield* Forbidden.make({
        action: check.action,
        reason: `${what}. ${permissionOf(use, owner)}`,
        missing: decision.missing,
      });
    }
  }
});

export const guard = (viewer: Viewer, located: Located, use: Use) =>
  Effect.flatMap(managedIn(located.volume.id), (paths) => require(viewer, located, use, paths));
