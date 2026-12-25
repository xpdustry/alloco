import { Backups, Ids } from "@alloco/contract";
import * as Schema from "effect/Schema";

import { plural } from "../ui/format.ts";

export const Tier = Schema.Literals(["last", "hourly", "daily", "weekly", "monthly"]);
export type Tier = typeof Tier.Type;

export interface TierView {
  readonly tier: Tier;
  readonly label: string;
  readonly keep: number;
  readonly unit: string;
  readonly hours: number;
  readonly every: string | null;
  readonly ink: string;
  readonly ring: string;
  readonly letter: string;
  readonly stops: ReadonlyArray<number>;
}

export const TIERS: ReadonlyArray<TierView> = [
  {
    tier: "last",
    label: "Latest",
    keep: 3,
    unit: "backup",
    hours: 0,
    every: null,
    ink: "bg-muted-foreground",
    ring: "border-muted-foreground",
    letter: "",
    stops: [1, 2, 3, 5, 10],
  },
  {
    tier: "hourly",
    label: "Hourly",
    keep: 24,
    unit: "hour",
    hours: 1,
    every: "Every hour",
    ink: "bg-chart-4",
    ring: "border-chart-4",
    letter: "H",
    stops: [1, 2, 3, 4, 8, 12, 24, 48],
  },
  {
    tier: "daily",
    label: "Daily",
    keep: 7,
    unit: "day",
    hours: 24,
    every: "Every day",
    ink: "bg-chart-2",
    ring: "border-chart-2",
    letter: "D",
    stops: [1, 2, 3, 4, 5, 6, 7, 14, 30],
  },
  {
    tier: "weekly",
    label: "Weekly",
    keep: 4,
    unit: "week",
    hours: 168,
    every: "Every week",
    ink: "bg-chart-3",
    ring: "border-chart-3",
    letter: "W",
    stops: [1, 2, 3, 4, 8, 12],
  },
  {
    tier: "monthly",
    label: "Monthly",
    keep: 6,
    unit: "month",
    hours: 720,
    every: "Every month",
    ink: "bg-chart-1",
    ring: "border-chart-1",
    letter: "M",
    stops: [1, 2, 3, 6, 12, 24],
  },
];

const LATEST_HINT =
  "Always keeps the newest scheduled backups, regardless of interval. Does not trigger backups on its own.";

export const hintOf = (tier: Tier) => (tier === "last" ? LATEST_HINT : null);

const MAX_KEEP = 999;
export const KEEP_PROBLEM = `Enter a whole number from 1 to ${MAX_KEEP}.`;

const WIDER: Readonly<Partial<Record<Tier, readonly [per: number, unit: string]>>> = {
  daily: [7, "week"],
  weekly: [52, "year"],
  monthly: [12, "year"],
};

const coverOf = ({ tier, unit }: TierView, keep: number): string => {
  const wider = WIDER[tier];
  if (tier === "hourly" && keep % 24 === 0) {
    const days = keep / 24;
    return days % 7 === 0 ? plural(days / 7, "week") : plural(days, "day");
  }
  return wider !== undefined && keep % wider[0] === 0
    ? plural(keep / wider[0], wider[1])
    : plural(keep, unit);
};

export const reachOf = (view: TierView, keep: number) =>
  view.tier === "last" ? `Newest ${keep}` : coverOf(view, keep);

export const tierLine = (view: TierView, keep: number) =>
  view.tier === "last"
    ? `Latest ${plural(keep, "backup")}`
    : `${view.label} for ${coverOf(view, keep)}`;

export const present = (tiers: Backups.BackupTiers) =>
  TIERS.flatMap((view) => {
    const keep = tiers[view.tier] ?? 0;
    return keep > 0 ? [{ view, keep }] : [];
  });

export const scheduleOf = (tiers: Backups.BackupTiers) => {
  const lines = present(tiers).map(({ view, keep }) => tierLine(view, keep));
  if (lines.length === 0) return "No scheduled backups";
  return lines.map((line, index) => (index === 0 ? line : line.toLowerCase())).join(", ");
};

export const summaryOf = (tiers: Backups.BackupTiers) => {
  const paced = present(tiers).filter(({ view }) => view.every !== null);
  const [longest] = paced.toSorted((a, b) => b.keep * b.view.hours - a.keep * a.view.hours);
  const every = paced[0]?.view.every ?? null;
  return every === null || longest === undefined
    ? "No scheduled backups"
    : `${every}, kept for ${coverOf(longest.view, longest.keep)}`;
};

const Typed = Schema.optionalKey(Schema.String);

export const PolicyDraft = Schema.Struct({
  name: Schema.String,
  tiers: Schema.Struct({
    last: Typed,
    hourly: Typed,
    daily: Typed,
    weekly: Typed,
    monthly: Typed,
  }),
  kind: Schema.Literals(["local", "s3"]),
  integrationId: Schema.NullOr(Ids.IntegrationId),
  bucket: Schema.String,
  region: Schema.String,
  prefix: Schema.String,
  addressing: Schema.Literals(["path", "virtual"]),
});
export type PolicyDraft = typeof PolicyDraft.Type;

export const NEW_POLICY: PolicyDraft = {
  name: "",
  tiers: { daily: "7" },
  kind: "local",
  integrationId: null,
  bucket: "",
  region: "us-east-1",
  prefix: "",
  addressing: "path",
};

const typedTiers = (tiers: Backups.BackupTiers): PolicyDraft["tiers"] => {
  const typed: { -readonly [K in Tier]?: string } = {};
  for (const { view, keep } of present(tiers)) typed[view.tier] = `${keep}`;
  return typed;
};

export const draftOf = (policy: Backups.BackupPolicy | null): PolicyDraft => {
  if (policy === null) return NEW_POLICY;
  const base = { ...NEW_POLICY, name: policy.name, tiers: typedTiers(policy.tiers) };
  return policy.destination.kind === "local" ? base : { ...base, ...policy.destination };
};

export const keepOf = (typed: string) => {
  const keep = /^\d+$/u.test(typed.trim()) ? Number(typed) : 0;
  return keep >= 1 && keep <= MAX_KEEP ? keep : null;
};

/** Follows the counts as they are typed. A count that is wrong for now leaves the one before it. */
export const settledTiers = (
  typed: PolicyDraft["tiers"],
  before: Backups.BackupTiers,
): Backups.BackupTiers => {
  const tiers: { -readonly [K in Tier]?: number } = {};
  for (const { tier, keep } of TIERS) {
    const text = typed[tier];
    if (text !== undefined) tiers[tier] = keepOf(text) ?? before[tier] ?? keep;
  }
  return tiers;
};

export const tiersIn = (typed: PolicyDraft["tiers"]): Backups.BackupTiers | null => {
  const tiers: { -readonly [K in Tier]?: number } = {};
  for (const { tier } of TIERS) {
    const text = typed[tier];
    if (text === undefined) continue;
    const keep = keepOf(text);
    if (keep === null) return null;
    tiers[tier] = keep;
  }
  return tiers;
};

export type DraftField = "name" | "integrationId" | "bucket" | "region" | "prefix";

export const draftProblems = (
  draft: PolicyDraft,
  otherNames: ReadonlyArray<string>,
): Readonly<Partial<Record<DraftField, string>>> => {
  const name = draft.name.trim();
  const bucket = draft.bucket.trim();
  const region = draft.region.trim();
  const s3 = draft.kind === "s3";
  return {
    ...(name === "" ? { name: "Enter a policy name." } : {}),
    ...(name.length > 64 ? { name: "Keep the name to 64 characters." } : {}),
    ...(otherNames.includes(name) ? { name: "A policy with this name already exists." } : {}),
    ...(s3 && draft.integrationId === null ? { integrationId: "Select an S3 integration." } : {}),
    ...(s3 && (bucket === "" || bucket.length > 255 || /\s/u.test(bucket))
      ? { bucket: "Enter a bucket name of 1 to 255 characters without spaces." }
      : {}),
    ...(s3 && (region === "" || region.length > 64)
      ? { region: "Enter a region of 1 to 64 characters." }
      : {}),
    ...(s3 && draft.prefix.trim().length > 512
      ? { prefix: "Keep the prefix to 512 characters." }
      : {}),
  };
};

export const destinationIn = (draft: PolicyDraft): Backups.BackupDestination | null => {
  if (draft.kind === "local") return { kind: "local" };
  return draft.integrationId === null
    ? null
    : {
        kind: "s3",
        integrationId: draft.integrationId,
        bucket: draft.bucket.trim(),
        region: draft.region.trim(),
        prefix: draft.prefix.trim(),
        addressing: draft.addressing,
      };
};

const sameDestination = Schema.toEquivalence(Schema.NullOr(Backups.BackupDestination));
const sameTiers = Schema.toEquivalence(PolicyDraft.fields.tiers);

export const hasMoved = (draft: PolicyDraft, initial: PolicyDraft) =>
  !sameDestination(destinationIn(draft), destinationIn(initial));

export const hasChanged = (draft: PolicyDraft, initial: PolicyDraft) =>
  draft.name.trim() !== initial.name ||
  !sameTiers(draft.tiers, initial.tiers) ||
  hasMoved(draft, initial);
