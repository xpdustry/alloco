import * as Schema from "effect/Schema";

import * as Ids from "./Ids.ts";
import { LINK_PATTERN } from "./IdSuffix.ts";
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
    "Parent resource for a child ID: the owning unit for a port, domain, managed file, or run, and the owning organisation for an integration, backup policy, role, or port range. Returns 404 if missing or inaccessible.",
});
export type ResourceParent = typeof ResourceParent.Type;
