import * as Schema from "effect/Schema";

import * as Ids from "./Ids.ts";
import { LINK_PATTERN } from "./pure/IdSuffix.ts";
import { listingChoices } from "./Scalars.ts";

export const LinkKind = Schema.Literals(["org", "project", "unit"])
  .annotate({
    identifier: "LinkKind",
  })
  .pipe(listingChoices);
export type LinkKind = typeof LinkKind.Type;
export const LinkCode = Schema.String.check(
  Schema.isPattern(new RegExp(`^${LINK_PATTERN}$`, "u")),
).annotate({ identifier: "LinkCode" });

export const LinkTarget = Schema.Struct({
  id: Schema.Union([Ids.OrgId, Ids.ProjectId, Ids.UnitId]),
  organisationId: Ids.OrgId,
}).annotate({
  identifier: "LinkTarget",
  description:
    "The resource and owning organisation for a panel link. The code is a long ID's last ten characters, or a short ID's whole suffix. Missing, ambiguous and inaccessible links all return 404.",
});
export type LinkTarget = typeof LinkTarget.Type;

/** An ID whose routes also name its parent: the unit or organisation it belongs to. */
export const ChildId = Schema.Union([
  Ids.PortId,
  Ids.DomainClaimId,
  Ids.ManagedFileId,
  Ids.RunId,
  Ids.IntegrationId,
  Ids.BackupPolicyId,
  Ids.RoleId,
  Ids.PortRangeId,
]).annotate({ identifier: "ChildId" });
export type ChildId = typeof ChildId.Type;

export const ResourceParent = Schema.Struct({
  id: ChildId,
  parentId: Schema.Union([Ids.UnitId, Ids.OrgId]),
}).annotate({
  identifier: "ResourceParent",
  description:
    "`parentId` is the unit of a port, domain, managed file or run, and the organisation of an integration, backup policy, role or port range. Answered only to who may list the resource under it; a hidden one is `404`, as a missing one is.",
});
export type ResourceParent = typeof ResourceParent.Type;
