import { ApprovedDomains } from "@alloco/contract";
import * as Str from "effect/String";

import { checkHostname } from "../account/shared/hostnames.ts";

export const approvedDomainProblem = (typed: string, approved: ReadonlyArray<string>) => {
  const entry = ApprovedDomains.normalize(typed);
  if (Str.isEmpty(entry)) return null;
  const problem = checkHostname(
    entry,
    "allowWildcard",
    "Write a hostname such as example.org, or *.example.org for every name beneath it.",
  );
  if (problem !== null) return problem;
  if (approved.includes(entry)) return `${entry} is already approved.`;
  return approved.length >= ApprovedDomains.MAX_ENTRIES
    ? `An organisation keeps at most ${ApprovedDomains.MAX_ENTRIES} approved domains.`
    : null;
};
