import type { Schemas } from "../api/client.ts";
import { isObject } from "../api/wire.ts";

type Destination = Schemas["BackupDestination"];
type Addressing = Extract<Destination, { readonly kind: "s3" }>["addressing"];

/** A policy's destination as typed: `local`, or a bucket reached through an S3 integration. */
export interface DestinationDraft {
  readonly kind: Destination["kind"];
  readonly integrationId: string;
  readonly bucket: string;
  readonly region: string;
  readonly prefix: string;
  readonly addressing: Addressing;
}

export const MAX_BUCKET = 255;
export const MAX_REGION = 64;
export const MAX_PREFIX = 512;

export const LOCAL_DRAFT: DestinationDraft = {
  kind: "local",
  integrationId: "",
  bucket: "",
  region: "us-east-1",
  prefix: "",
  addressing: "path",
};

export const destinationDraftOf = (destination: Destination): DestinationDraft =>
  destination.kind === "local" ? LOCAL_DRAFT : { ...destination };

type Typed = "integrationId" | "bucket" | "region" | "prefix";

/** What is wrong with each field of an S3 destination, in the order they are shown. */
export const destinationProblems = (
  draft: DestinationDraft,
): Readonly<Partial<Record<Typed, string>>> => {
  if (draft.kind === "local") return {};
  const bucket = draft.bucket.trim();
  const region = draft.region.trim();
  return {
    ...(draft.integrationId === "" ? { integrationId: "Select an S3 integration." } : {}),
    ...(bucket === "" || bucket.length > MAX_BUCKET || /\s/u.test(bucket)
      ? { bucket: `Enter a bucket name of 1–${MAX_BUCKET} characters with no spaces.` }
      : {}),
    ...(draft.prefix.trim().length > MAX_PREFIX
      ? { prefix: `Keep the prefix to ${MAX_PREFIX} characters.` }
      : {}),
    ...(region === "" || region.length > MAX_REGION
      ? { region: `Enter a region of 1–${MAX_REGION} characters.` }
      : {}),
  };
};

export const destinationProblem = (draft: DestinationDraft): string | null =>
  Object.values(destinationProblems(draft))[0] ?? null;

/** The destination a draft names, or `null` until it names a whole one. */
export const destinationIn = (draft: DestinationDraft): Destination | null => {
  if (destinationProblem(draft) !== null) return null;
  return draft.kind === "local"
    ? { kind: "local" }
    : {
        kind: "s3",
        integrationId: draft.integrationId,
        bucket: draft.bucket.trim(),
        region: draft.region.trim(),
        prefix: draft.prefix.trim(),
        addressing: draft.addressing,
      };
};

export const sameDestination = (a: DestinationDraft, b: DestinationDraft) =>
  JSON.stringify(destinationIn(a)) === JSON.stringify(destinationIn(b)) &&
  destinationIn(a) !== null;

const KINDS: ReadonlyArray<Destination["kind"]> = ["local", "s3"];
const ADDRESSINGS: ReadonlyArray<Addressing> = ["path", "virtual"];

const textOf = (value: unknown, fallback: string) => (typeof value === "string" ? value : fallback);

/** Restores a stored draft's destination; anything unreadable falls back to the node's own. */
export const parseDestinationDraft = (value: unknown): DestinationDraft => {
  if (!isObject(value)) return LOCAL_DRAFT;
  return {
    kind: KINDS.find((kind) => kind === value["kind"]) ?? LOCAL_DRAFT.kind,
    integrationId: textOf(value["integrationId"], LOCAL_DRAFT.integrationId),
    bucket: textOf(value["bucket"], LOCAL_DRAFT.bucket),
    region: textOf(value["region"], LOCAL_DRAFT.region),
    prefix: textOf(value["prefix"], LOCAL_DRAFT.prefix),
    addressing:
      ADDRESSINGS.find((addressing) => addressing === value["addressing"]) ??
      LOCAL_DRAFT.addressing,
  };
};
