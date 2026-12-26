/** Turns what a domain check asked and heard into the `lastCheck` a domain reports. */
import { type Gateway, Printable } from "@alloco/contract";
import * as Arr from "effect/Array";

import type { AddressAnswer, TxtAnswer } from "./DnsCheck.ts";

type Check = Gateway.DomainCheck;

/** Where a waiting claim's activation stopped although its DNS and ownership were in order. */
export type Held = "taken" | "releasing" | "moved";

const CLOUDFLARE_EDGE = "an address of Cloudflare's edge";

/**
 * A name may publish as many records as fit a DNS answer, each TXT value up to 64 KiB: what a
 * check stores and reports of them is bounded, mismatches first since they are what needs fixing.
 */
const MAX_FOUND = 32;
const MAX_VALUE_CHARS = 512;

type Found = Check["found"][number];

const bounded = (found: ReadonlyArray<Found>): Pick<Check, "found" | "omitted"> => ({
  found: Arr.map(
    found.length <= MAX_FOUND
      ? found
      : Arr.take(
          [
            ...Arr.filter(found, (record) => !record.matches),
            ...Arr.filter(found, (record) => record.matches),
          ],
          MAX_FOUND,
        ),
    (record) =>
      record.value.length <= MAX_VALUE_CHARS
        ? record
        : { ...record, value: `${record.value.slice(0, MAX_VALUE_CHARS)}…` },
  ),
  omitted: Math.max(0, found.length - MAX_FOUND),
});

export const addressCheck = (
  answer: AddressAnswer,
  nodeAddresses: ReadonlyArray<string>,
  cloudflare: ReadonlyArray<string>,
): Check => {
  const found = Arr.map(answer.records, (record) => ({
    type: record.type,
    value: record.value,
    matches: record.target !== "elsewhere",
  }));
  const status =
    answer.error !== null
      ? "lookup_failed"
      : found.length === 0
        ? "missing"
        : Arr.every(found, (record) => record.matches)
          ? "ok"
          : "points_elsewhere";
  return {
    check: "address",
    status,
    name: answer.name,
    expected: cloudflare.length === 0 ? nodeAddresses : [...nodeAddresses, CLOUDFLARE_EDGE],
    ...bounded(found),
    resolver: answer.resolver,
    error: answer.error,
  };
};

export const txtCheck = (check: "txt" | "zone_txt", answer: TxtAnswer, expected: string): Check => {
  const found = Arr.map(answer.values, (value) => ({
    type: "TXT" as const,
    value,
    matches: value === expected,
  }));
  const status =
    answer.error !== null
      ? "lookup_failed"
      : found.length === 0
        ? "missing"
        : Arr.some(found, (record) => record.matches)
          ? "ok"
          : "wrong_value";
  return {
    check,
    status,
    name: answer.name,
    expected: [expected],
    ...bounded(found),
    resolver: answer.resolver,
    error: answer.error,
  };
};

/** What Cloudflare said of a zone through an integration: its status, or why it could not say. */
export type CloudflareSeen =
  | { readonly status: string }
  | { readonly error: string; readonly absent: boolean };

export const cloudflareCheck = (zone: string, seen: CloudflareSeen): Check => ({
  check: "cloudflare",
  status:
    "status" in seen
      ? seen.status === "active"
        ? "ok"
        : "wrong_value"
      : seen.absent
        ? "missing"
        : "lookup_failed",
  name: zone,
  expected: ["active"],
  found:
    "status" in seen
      ? [{ type: "zone", value: seen.status, matches: seen.status === "active" }]
      : [],
  resolver: null,
  error: "status" in seen ? null : seen.error,
  omitted: 0,
});

const isOk = (check: Check) => check.status === "ok";

/**
 * The origin lock admits Cloudflare's edge alone, so a hostname resolving straight to this node
 * serves 403. `provider`: alloco itself keeps the record DNS-only. `dns`: inferred from the answer.
 */
export const originLockWarnings = (
  domain: {
    readonly hostname: string;
    readonly originLock: boolean;
    readonly provisionDns: boolean;
    readonly proxied: boolean;
  },
  answer: AddressAnswer,
): ReadonlyArray<Gateway.DomainCheckWarning> => {
  if (!domain.originLock) return [];
  const fix = "Proxy the record through Cloudflare, or turn origin lock off.";
  if (domain.provisionDns && !domain.proxied) {
    return [
      {
        code: "origin_lock_unproxied",
        source: "provider",
        detail: `alloco keeps ${domain.hostname}'s records at Cloudflare DNS-only, so visitors reach this node directly and origin lock answers them 403. ${fix}`,
      },
    ];
  }
  const direct = Arr.filter(answer.records, (record) => record.target === "node");
  return direct.length === 0
    ? []
    : [
        {
          code: "origin_lock_unproxied",
          source: "dns",
          detail: Printable.escape(
            `${answer.name} resolves straight to this node (${Arr.join(
              Arr.map(direct, (record) => record.value),
              ", ",
            )}), so origin lock answers its visitors 403. ${fix}`,
          ),
        },
      ];
};

const METHOD: { readonly [M in Gateway.VerificationMethod]: string } = {
  txt: "its TXT record",
  cloudflare: "the organisation's Cloudflare zone",
  zone: "the zone the organisation proved",
  org_override: "a domain a node admin approved for the organisation",
  first_claim: "the former first_claim_wins policy",
  manual: "a node admin",
};

const HELD: { readonly [H in Held]: string } = {
  taken:
    "Its DNS and ownership are in order, but another project verified an overlapping name first.",
  releasing:
    "Its DNS and ownership are in order; the gateway is still letting go of the name's previous route. alloco checks again shortly.",
  moved:
    "What its ownership rested on changed while it was being checked. alloco checks again shortly.",
};

const addressSentence = (check: Check) => {
  if (check.status === "ok") return [];
  if (check.status === "lookup_failed") {
    return [`DNS could not be asked about ${check.name}: ${check.error ?? "no answer"}.`];
  }
  if (check.status !== "points_elsewhere") return [`${check.name} has no A or AAAA record yet.`];
  const stale = Arr.filter(check.found, (record) => !record.matches);
  const [records, them] = stale.length === 1 ? ["a record", "it"] : ["records", "them"];
  return [
    `${check.name} has ${records} pointing elsewhere: ${Arr.join(
      Arr.map(stale, (record) => `${record.type} ${record.value}`),
      ", ",
    )}. Remove ${them}, or point ${them} at this node.`,
    ...(check.omitted === 0 ? [] : [`${check.omitted} more of its records are not listed here.`]),
  ];
};

const cloudflareSentence = (check: Check) => {
  if (check.status === "lookup_failed") {
    return `Cloudflare could not be asked about ${check.name}: ${check.error ?? "no answer"}.`;
  }
  return check.status === "wrong_value"
    ? `Cloudflare holds ${check.name} as ${check.found[0]?.value ?? "inactive"}, not active.`
    : `The Cloudflare integration's token cannot see the zone ${check.name}.`;
};

const txtSentence = (check: Check) => {
  if (check.status === "lookup_failed") {
    return `DNS could not be asked about ${check.name}: ${check.error ?? "no answer"}.`;
  }
  return check.status === "wrong_value"
    ? `The TXT record ${check.name} is published with another value.`
    : `The TXT record ${check.name} is not published.`;
};

const UNHELD = "this domain does not reserve its hostname and alloco will not write DNS records";

/** What to do at Cloudflare about a zone that is not seen active; none when it did not answer. */
const zoneAdvice = (check: Check) =>
  check.status === "wrong_value"
    ? "Finish setting up the zone in Cloudflare"
    : "Update the integration with a token that can read this zone";

/** Why a domain that holds its hostname cannot move to an integration of `zone`, if it cannot. */
export const moveRefusal = (zone: string, seen: CloudflareSeen): string | null => {
  const check = cloudflareCheck(zone, seen);
  if (check.status === "ok") return null;
  const advice =
    check.status === "lookup_failed" ? "Try again" : `${zoneAdvice(check)}, then move the domain`;
  return Printable.escape(
    `${cloudflareSentence(check)} The domain stays on its current integration. ${advice}.`,
  );
};

export const zoneWait = (zone: string, seen: CloudflareSeen): string | null => {
  const check = cloudflareCheck(zone, seen);
  if (check.status === "ok") return null;
  const said = cloudflareSentence(check);
  const wait =
    check.status === "lookup_failed"
      ? `${said} Until Cloudflare marks the zone active, ${UNHELD}.`
      : `${said} ${zoneAdvice(check)}: until the zone is active, ${UNHELD}.`;
  return Printable.escape(`${wait} alloco checks again every minute.`);
};

const proofSentence = (check: Check) =>
  check.check === "cloudflare" ? cloudflareSentence(check) : txtSentence(check);

interface Seen {
  readonly active: boolean;
  readonly address: Check;
  readonly proofs: ReadonlyArray<Check>;
  readonly proof: Gateway.VerificationMethod | null;
  /** What stands against the claim going without proof of its own, in full sentences. */
  readonly foreign: string | null;
  readonly held: Held | null;
}

const sentences = (seen: Seen): string => {
  const address = addressSentence(seen.address);
  if (seen.active) {
    return isOk(seen.address)
      ? `DNS points at this node${seen.proof === null ? "" : `; verified by ${METHOD[seen.proof]}`}.`
      : Arr.join(address, " ");
  }
  if (seen.held !== null) return HELD[seen.held];
  const proof =
    seen.proof !== null
      ? []
      : [...(seen.foreign === null ? [] : [seen.foreign]), ...Arr.map(seen.proofs, proofSentence)];
  const waiting = [...address, ...proof];
  return waiting.length === 0 ? "Its DNS and ownership are in order." : Arr.join(waiting, " ");
};

/**
 * One sentence per thing the domain still waits for; what it rests on once nothing is left. It
 * quotes what DNS and Cloudflare said and is shown as it is, so it is made printable here; the
 * checks beside it keep what was heard character for character.
 */
export const summarize = (seen: Seen): string => Printable.escape(sentences(seen));
