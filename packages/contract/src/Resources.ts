import * as Schema from "effect/Schema";

import * as Ids from "./Ids.ts";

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
