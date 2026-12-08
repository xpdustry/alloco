/** Persists the open backup policy editor draft in sessionStorage per organisation. */
import { seenIn, type SeenRevision } from "../api/seen.ts";
import { isObject } from "../api/wire.ts";
import { sessionDrafts, type DraftFamily } from "../drafts/sessionDraft.ts";
import { type DestinationDraft, parseDestinationDraft } from "./destinationDraft.ts";
import { keptTiers, type Tiers } from "./Ladder.tsx";

export interface PolicyDraft {
  readonly target: string;
  readonly name: string;
  readonly tiers: Tiers;
  readonly destination?: DestinationDraft;
  readonly revision?: SeenRevision;
}

const TIERS = new Set(["last", "hourly", "daily", "weekly", "monthly"]);

const isTiers = (value: unknown): value is Tiers =>
  isObject(value) &&
  !Array.isArray(value) &&
  Object.entries(value).every(
    ([tier, keep]) => TIERS.has(tier) && Number.isInteger(keep) && Number(keep) >= 0,
  );

const isRevision = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/** Parses a stored draft and restores its saved revision as a SeenRevision for conflict detection. */
export const parseDraft = (value: unknown): PolicyDraft | null => {
  if (!isObject(value)) return null;
  const { target, name, tiers, destination, revision } = value;
  if (typeof target !== "string" || typeof name !== "string" || !isTiers(tiers)) return null;
  return {
    target,
    name,
    tiers: keptTiers(tiers),
    ...(destination === undefined ? {} : { destination: parseDestinationDraft(destination) }),
    ...(isRevision(revision) ? { revision: seenIn({ revision }) } : {}),
  };
};

export const policyFamily: DraftFamily<PolicyDraft> = { family: "policy", parse: parseDraft };

export const policyDrafts = sessionDrafts(policyFamily);
