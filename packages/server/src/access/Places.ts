/** Where access is held and checked: the node, an organisation, a project or a server. */
import { Access, type Ids } from "@alloco/contract";
import { Places } from "@alloco/contract/pure";

/** A place inside an organisation. */
type TenantPlace =
  | { readonly kind: "org"; readonly org: Ids.OrgId }
  | { readonly kind: "project"; readonly org: Ids.OrgId; readonly project: Ids.ProjectId }
  | {
      readonly kind: "unit";
      readonly org: Ids.OrgId;
      readonly project: Ids.ProjectId;
      readonly unit: Ids.UnitId;
    };

/** The node holds every organisation, an organisation its projects, a project its servers. */
export type Place = { readonly kind: "node" } | TenantPlace;

export const NODE: Place = { kind: "node" };

export const scopeOf = (place: Place): Access.Scope => {
  if (place.kind === "node") return Access.NODE_SCOPE;
  if (place.kind === "org") return Access.orgScope(place.org);
  return place.kind === "project"
    ? Access.projectScope(place.project)
    : Access.unitScope(place.unit);
};

/** The organisation `place` is in; the node itself for the node, which is in none. */
export const orgOf = (place: Place): Place =>
  place.kind === "node" ? place : { kind: "org", org: place.org };

export const projectOf = (place: Place): Place | undefined =>
  place.kind === "node" || place.kind === "org"
    ? undefined
    : { kind: "project", org: place.org, project: place.project };

/** Returns true if a grant on `held` covers the entirety of `target`. */
export const covers: (held: Place, target: Place) => boolean = Places.covers;

/** Returns true if `held` and `target` overlap in either direction (ancestor, descendant, or equal). */
export const touches: (held: Place, target: Place) => boolean = Places.touches;
