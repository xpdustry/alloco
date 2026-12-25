import { ApprovedDomains } from "@alloco/contract";
import * as Str from "effect/String";

const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;
const NUMBER = /^\d+$/u;

const isHostname = (entry: string) => {
  const labels = (ApprovedDomains.isWildcard(entry) ? entry.slice(2) : entry).split(".");
  return (
    entry.length <= 253 &&
    labels.length >= 2 &&
    labels.every((label) => LABEL.test(label)) &&
    !NUMBER.test(labels.at(-1) ?? "")
  );
};

export const approvedDomainProblem = (typed: string, approved: ReadonlyArray<string>) => {
  const entry = ApprovedDomains.normalize(typed);
  if (Str.isEmpty(entry)) return null;
  if (!isHostname(entry))
    return "Write a hostname such as example.org, or *.example.org for every name beneath it.";
  if (approved.includes(entry)) return `${entry} is already approved.`;
  return approved.length >= ApprovedDomains.MAX_ENTRIES
    ? `An organisation keeps at most ${ApprovedDomains.MAX_ENTRIES} approved domains.`
    : null;
};
