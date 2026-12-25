import type { Gateway } from "@alloco/contract";

import type { DomainTone } from "./unitDomainViews.ts";

const RESULTS: Readonly<Record<Gateway.DomainCheck["status"], DomainTone>> = {
  ok: { label: "OK", variant: "success" },
  missing: { label: "Missing", variant: "destructive" },
  wrong_value: { label: "Wrong value", variant: "destructive" },
  points_elsewhere: { label: "Stale", variant: "destructive" },
  lookup_failed: { label: "Lookup failed", variant: "warning" },
};

const TYPES: Readonly<Record<Gateway.DomainCheck["check"], string>> = {
  address: "A/AAAA",
  txt: "TXT",
  zone_txt: "TXT",
  cloudflare: "Zone",
};

const foundWords = ({ check, found, omitted, error }: Gateway.DomainCheck) => {
  if (found.length === 0) return error ?? "missing";
  return [
    ...found.map(({ type, value }) => (check === "address" ? `${type} ${value}` : value)),
    ...(omitted > 0 ? [`${omitted} more`] : []),
  ].join(", ");
};

export const domainDiagnostics = ({ checks }: Gateway.DomainLastCheck) =>
  checks.map((check, index) => ({
    key: `${check.check}-${index}`,
    type: TYPES[check.check],
    name: check.name,
    expected: check.expected.length === 0 ? "none" : check.expected.join(", "),
    found: foundWords(check),
    result: RESULTS[check.status],
  }));

export const answeringResolver = ({ checks }: Gateway.DomainLastCheck) =>
  checks.find(({ resolver }) => resolver !== null)?.resolver?.server ?? null;

const ORIGIN_LOCK =
  "Origin lock is on for a DNS-only record, which returns 403. Proxy this record through Cloudflare or turn off origin lock.";

export const domainWarnings = ({
  checks,
  warnings,
}: Gateway.DomainLastCheck): ReadonlyArray<string> => [
  ...checks
    .filter(({ check }) => check === "address")
    .flatMap(({ found }) => found.filter(({ matches }) => !matches))
    .map(
      ({ type, value }) =>
        `Stale ${type} record ${value} points elsewhere. Remove it so ${type === "AAAA" ? "IPv6 traffic" : "traffic"} reaches this node.`,
    ),
  ...(warnings.some(({ code }) => code === "origin_lock_unproxied") ? [ORIGIN_LOCK] : []),
];

const METHODS: Readonly<Record<Gateway.VerificationMethod, string>> = {
  txt: "TXT record",
  cloudflare: "Cloudflare zone",
  zone: "Proven zone",
  org_override: "Approved domain",
  first_claim: "First claim",
  manual: "Skipped by a node admin",
};

export const verificationWords = ({ method }: Gateway.DomainVerification) =>
  method === null ? null : METHODS[method];
