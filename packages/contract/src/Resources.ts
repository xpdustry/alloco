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
  description: "Resolved resource for a short panel link code (404 if missing or ambiguous).",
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
    "Owning unit (for port/domain/managed file/run) or org (for integration/policy/role/range).",
});
