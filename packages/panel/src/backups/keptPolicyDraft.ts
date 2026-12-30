import { Backups, Ids } from "@alloco/contract";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Command, Mount } from "effect/ui";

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

/** A rehearsed screen leaves the draft alone: it would open a dialog, which takes the next Back. */
export const ReadPolicyDraft = Mount.make(
  "ReadPolicyDraft",
  { args: { organisationId: Ids.OrgId } },
  (tab: HTMLElement, { organisationId }) =>
    tab.closest("[data-rehearsal]") === null
      ? drafts.read(keyOf(organisationId))
      : Effect.succeed(null),
);

export const KeepPolicyDraft = Command.make(
  "KeepPolicyDraft",
  { args: { organisationId: Ids.OrgId, kept: Schema.NullOr(KeptPolicy) } },
  ({ organisationId, kept }) => drafts.keep(keyOf(organisationId), kept),
);
