import { ApprovedDomains } from "@alloco/contract/pure";

import { isHostname } from "../units/dns.ts";

/** Why `typed` cannot join `approved` (the node has the last word), or `null` when it can. */
export const entryProblem = (typed: string, approved: ReadonlyArray<string>) => {
  const entry = ApprovedDomains.normalize(typed);
  if (entry === "") return null;
  if (!isHostname(entry, ApprovedDomains.isWildcard(entry))) {
    return "Write a hostname such as example.org, or *.example.org for every name beneath it.";
  }
  if (approved.includes(entry)) return `${entry} is already approved.`;
  return approved.length >= ApprovedDomains.MAX_ENTRIES
    ? `An organisation keeps at most ${ApprovedDomains.MAX_ENTRIES} approved domains.`
    : null;
};

/** What the claim dialog tells of `hostname`: whether the node will verify it at once. */
export const approvalHint = (approved: ReadonlyArray<string> | undefined, hostname: string) =>
  approved !== undefined &&
  isHostname(ApprovedDomains.normalize(hostname), true) &&
  ApprovedDomains.approving(approved, hostname) !== undefined
    ? "This domain is approved for your organisation and will be verified immediately."
    : null;
