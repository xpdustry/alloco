import { Backups, Ids } from "@alloco/contract";
import * as Schema from "effect/Schema";
import { Command } from "effect/ui";

import { draftsOf } from "../browser/keptDraft.ts";
import { PolicyDraft } from "./backupPolicyDraft.ts";

export const KeptPolicy = Schema.Struct({
  /** Null for a policy that is not created yet. */
  policyId: Schema.NullOr(Ids.BackupPolicyId),
  revision: Schema.NullOr(Schema.Finite),
  draft: PolicyDraft,
  tiers: Backups.BackupTiers,
});
type KeptPolicy = typeof KeptPolicy.Type;

const drafts = draftsOf(KeptPolicy);

const keyOf = (organisationId: Ids.OrgId) => `alloco_draft_next-policy_${organisationId}`;

export const ReadPolicyDraft = Command.make(
  "ReadPolicyDraft",
  { args: { organisationId: Ids.OrgId } },
  ({ organisationId }) => drafts.read(keyOf(organisationId)),
);

export const KeepPolicyDraft = Command.make(
  "KeepPolicyDraft",
  { args: { organisationId: Ids.OrgId, kept: Schema.NullOr(KeptPolicy) } },
  ({ organisationId, kept }) => drafts.keep(keyOf(organisationId), kept),
);
