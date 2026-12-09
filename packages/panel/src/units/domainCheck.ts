import type { Schemas } from "../api/client.ts";
import type { BadgeTone } from "../ui/Badge.tsx";

type Check = Schemas["DomainCheck"];
type LastCheck = Schemas["DomainLastCheck"];

interface Result {
  readonly label: string;
  readonly tone: BadgeTone;
}

const RESULTS: Readonly<Record<Check["status"], Result>> = {
  ok: { label: "OK", tone: "success" },
  missing: { label: "Missing", tone: "danger" },
  wrong_value: { label: "Wrong value", tone: "danger" },
  points_elsewhere: { label: "Stale", tone: "danger" },
  lookup_failed: { label: "Lookup failed", tone: "warning" },
};

const TYPES: Readonly<Record<Check["check"], string>> = {
  address: "A/AAAA",
  txt: "TXT",
  zone_txt: "TXT",
  cloudflare: "Zone",
};

export interface DiagnosticRow {
  readonly key: string;
  readonly type: string;
  readonly name: string;
  readonly expected: string;
  readonly found: string;
  readonly result: Result;
}

const foundOf = (check: Check) => {
  const values = check.found.map((record) =>
    check.check === "address" ? `${record.type} ${record.value}` : record.value,
  );
  const omitted = check.omitted ?? 0;
  const more = omitted > 0 ? [`${omitted} more`] : [];
  if (values.length === 0) return check.error ?? "missing";
  return [...values, ...more].join(", ");
};

/** One row per thing the latest check looked at: what it expected, found, and made of it. */
export const diagnosticsOf = (last: LastCheck): ReadonlyArray<DiagnosticRow> =>
  last.checks.map((check, index) => ({
    key: `${check.check}-${index}`,
    type: TYPES[check.check],
    name: check.name,
    expected: check.expected.length === 0 ? "none" : check.expected.join(", "),
    found: foundOf(check),
    result: RESULTS[check.status],
  }));

/** The DNS server that answered the latest check, when one did. */
export const resolverOf = (last: LastCheck): string | null =>
  last.checks.find((check) => check.resolver !== null)?.resolver?.server ?? null;

const ORIGIN_LOCK =
  "Origin lock is on for a DNS-only record, which returns 403. Proxy this record through Cloudflare or turn off origin lock.";

/** One sentence per thing to fix, from records pointing away to warnings the check raised. */
export const calloutsOf = (last: LastCheck): ReadonlyArray<string> => [
  ...last.checks
    .filter((check) => check.check === "address")
    .flatMap((check) => check.found.filter((record) => !record.matches))
    .map((record) =>
      record.type === "AAAA"
        ? `Stale AAAA record ${record.value} points elsewhere. Remove it so IPv6 traffic reaches this node.`
        : `Stale ${record.type} record ${record.value} points elsewhere. Remove it so traffic reaches this node.`,
    ),
  ...(last.warnings.some((warning) => warning.code === "origin_lock_unproxied")
    ? [ORIGIN_LOCK]
    : []),
];

const METHODS: Readonly<Record<Schemas["VerificationMethod"], string>> = {
  txt: "TXT record",
  cloudflare: "Cloudflare zone",
  zone: "Proven zone",
  org_override: "Lifted verification",
  first_claim: "First claim",
  manual: "Skipped by a node admin",
};

export const methodOf = (verification: Schemas["DomainVerification"]): string | null =>
  verification.method === null ? null : METHODS[verification.method];
