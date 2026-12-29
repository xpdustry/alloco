/** Says what a domain check asked and heard, for the `lastCheck` a domain reports. */
import { type Gateway, Printable } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Order from "effect/Order";

import type { AddressAnswer, TxtAnswer } from "./DnsCheck.ts";

type Check = Gateway.DomainCheck;

/** A name's owner may publish any number of records, each up to 64 KiB. */
const MAX_FOUND = 32;
const MAX_VALUE_CHARS = 512;

const matchesLast = Order.mapInput(
  Order.Boolean,
  (record: Gateway.DomainCheck["found"][number]) => record.matches,
);

const bounded = (found: ReadonlyArray<Gateway.DomainCheck["found"][number]>) => ({
  found: Arr.map(
    found.length <= MAX_FOUND ? found : Arr.take(Arr.sort(found, matchesLast), MAX_FOUND),
    ({ type, value, matches }) => ({
      type,
      value: value.length <= MAX_VALUE_CHARS ? value : `${value.slice(0, MAX_VALUE_CHARS)}…`,
      matches,
    }),
  ),
  omitted: Math.max(0, found.length - MAX_FOUND),
});

export const addressCheck = (
  { name, resolver, error, records }: AddressAnswer,
  nodeAddresses: ReadonlyArray<string>,
  cloudflare: ReadonlyArray<string>,
): Check => {
  const found = Arr.map(records, ({ type, value, target }) => ({
    type,
    value,
    matches: target !== "elsewhere",
  }));
  const pointing = found.every((record) => record.matches) ? "ok" : "points_elsewhere";
  return {
    check: "address",
    status: error !== null ? "lookup_failed" : found.length === 0 ? "missing" : pointing,
    name,
    expected:
      cloudflare.length === 0
        ? nodeAddresses
        : [...nodeAddresses, "an address of Cloudflare's edge"],
    ...bounded(found),
    resolver,
    error,
  };
};

export const txtCheck = (
  check: "txt" | "zone_txt",
  { name, resolver, error, values }: TxtAnswer,
  expected: string,
): Check => {
  const found = Arr.map(values, (value) => ({
    type: "TXT" as const,
    value,
    matches: value === expected,
  }));
  const published = found.some((record) => record.matches) ? "ok" : "wrong_value";
  return {
    check,
    status: error !== null ? "lookup_failed" : found.length === 0 ? "missing" : published,
    name,
    expected: [expected],
    ...bounded(found),
    resolver,
    error,
  };
};

/** What Cloudflare said of a zone through an integration: its status, or why it could not say. */
export type CloudflareSeen =
  | { readonly status: string }
  | { readonly error: string; readonly absent: boolean };

export const cloudflareCheck = (zone: string, seen: CloudflareSeen): Check => {
  const base = { check: "cloudflare", name: zone, expected: ["active"], resolver: null } as const;
  if ("error" in seen) {
    const status = seen.absent ? "missing" : "lookup_failed";
    return { ...base, status, found: [], error: seen.error, omitted: 0 };
  }
  const matches = seen.status === "active";
  return {
    ...base,
    status: matches ? "ok" : "wrong_value",
    ...bounded([{ type: "zone", value: seen.status, matches }]),
    error: null,
  };
};

/** The origin lock lets Cloudflare alone through, so visitors sent straight here get a 403. */
export const originLockWarnings = (
  originLock: boolean,
  { name, records }: AddressAnswer,
): ReadonlyArray<Gateway.DomainCheckWarning> => {
  const direct = Arr.filter(records, ({ target }) => target === "node");
  if (!originLock || direct.length === 0) return [];
  const addresses = Arr.join(
    Arr.map(direct, ({ value }) => value),
    ", ",
  );
  return [
    {
      code: "origin_lock_unproxied",
      source: "dns",
      detail: Printable.escape(
        `${name} resolves straight to this node (${addresses}), so origin lock answers its visitors 403. Proxy the record through Cloudflare, or turn origin lock off.`,
      ),
    },
  ];
};

const elsewhere = (check: Check) => {
  const stale = Arr.filter(check.found, (record) => !record.matches);
  const [records, them] = stale.length === 1 ? ["a record", "it"] : ["records", "them"];
  const listed = Arr.join(
    Arr.map(stale, ({ type, value }) => `${type} ${value}`),
    ", ",
  );
  const more =
    check.omitted === 0 ? "" : ` ${check.omitted} more of its records are not listed here.`;
  return `${check.name} has ${records} pointing elsewhere: ${listed}. Remove ${them}, or point ${them} at this node.${more}`;
};

/** What is wrong, when something is. */
const sentence = (check: Check) => {
  const { name, status } = check;
  if (status === "lookup_failed") {
    const asked = check.check === "cloudflare" ? "Cloudflare" : "DNS";
    return `${asked} could not be asked about ${name}: ${check.error ?? "no answer"}.`;
  }
  if (check.check === "address") {
    return status === "missing" ? `${name} has no A or AAAA record yet.` : elsewhere(check);
  }
  if (check.check === "cloudflare") {
    return status === "missing"
      ? `The Cloudflare integration's token cannot see the zone ${name}.`
      : `Cloudflare holds ${name} as ${check.found[0]?.value ?? "inactive"}, not active.`;
  }
  return status === "missing"
    ? `The TXT record ${name} is not published.`
    : `The TXT record ${name} is published with another value.`;
};

const UNHELD = "this domain does not reserve its hostname and Alloco will not write DNS records";

/** Why a zone gives a TCP or UDP port's domain nothing, if so: for one that waits, or that moves. */
export const zoneProblem = (
  zone: string,
  seen: CloudflareSeen,
  use: "wait" | "move",
): string | null => {
  const check = cloudflareCheck(zone, seen);
  if (check.status === "ok") return null;
  const advice =
    check.status === "wrong_value"
      ? "Finish setting up the zone in Cloudflare"
      : "Update the integration with a token that can read this zone";
  const silent = check.status === "lookup_failed";
  const next = {
    move: `The domain stays on its current integration. ${silent ? "Try again" : `${advice}, then move the domain`}.`,
    wait: `${silent ? "Until Cloudflare marks the zone active" : `${advice}: until the zone is active`}, ${UNHELD}. Alloco checks again every minute.`,
  };
  return Printable.escape(`${sentence(check)} ${next[use]}`);
};

const METHOD: { readonly [M in Gateway.VerificationMethod]: string } = {
  txt: "its TXT record",
  cloudflare: "the organisation's Cloudflare zone",
  zone: "the zone the organisation proved",
  org_override: "a domain a node admin approved for the organisation",
  first_claim: "the former first_claim_wins policy",
  manual: "a node admin",
};

/** Why a claim whose DNS and ownership are in order still waits. */
const HELD = {
  taken:
    "Its DNS and ownership are in order, but another project verified an overlapping name first.",
  releasing:
    "Its DNS and ownership are in order; the gateway is still letting go of the name's previous route. Alloco checks again shortly.",
  moved:
    "What its ownership rested on changed while it was being checked. Alloco checks again shortly.",
};

/** What the domain still waits for, or what it rests on. Printable, as it quotes what DNS said. */
export const summarize = (seen: {
  readonly active: boolean;
  readonly address: Check;
  readonly proofs: ReadonlyArray<Check>;
  readonly method: Gateway.VerificationMethod | null;
  readonly foreign: string | null;
  readonly held: keyof typeof HELD | null;
}): string => {
  const { active, address, method, foreign, held } = seen;
  if (active && address.status === "ok") {
    return `DNS points at this node${method === null ? "" : `; verified by ${METHOD[method]}`}.`;
  }
  if (!active && held !== null) return HELD[held];
  const proofs =
    active || method !== null
      ? []
      : [
          ...(foreign === null ? [] : [`${foreign} This claim needs a proof of its own.`]),
          ...Arr.map(seen.proofs, sentence),
        ];
  const wrong = [...(address.status === "ok" ? [] : [sentence(address)]), ...proofs];
  return wrong.length === 0
    ? "Its DNS and ownership are in order."
    : Printable.escape(Arr.join(wrong, " "));
};
