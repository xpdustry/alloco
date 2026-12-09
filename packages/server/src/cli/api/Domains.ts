import { Gateway, Ids } from "@alloco/contract";
import * as Arr from "effect/Array";
import { Command, Flag } from "effect/cli";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as Args from "./Args.ts";
import * as Calls from "./Calls.ts";
import { type CliExit, EXIT, stop, usage } from "./Exit.ts";
import * as Parents from "./Parents.ts";
import * as Render from "./Render.ts";

const certificateOf = (domain: Gateway.HttpDomain) => {
  if (domain.acmeState === "waiting_for_dns") return "waiting for DNS";
  const { certificate } = domain;
  if (certificate.state === "failed") return `failed: ${certificate.reason ?? "unknown"}`;
  if (certificate.state === "pending") return "pending";
  return `active until ${Render.when(certificate.notAfter)}`;
};

const recordsOf = (dns: Gateway.DnsProvisioning | null, proxied = false) => {
  if (dns === null) return "-";
  const state = proxied ? `${dns.state}, proxied` : dns.state;
  return dns.detail === null ? state : `${state}: ${dns.detail}`;
};

const METHODS: Readonly<Record<Gateway.VerificationMethod, string>> = {
  txt: "its TXT record",
  cloudflare: "the organisation's Cloudflare zone",
  zone: "a zone the organisation proved",
  org_override: "the node's exemption of the organisation",
  first_claim: "the node's first_claim_wins policy",
  manual: "hand, on the node",
};

const verificationOf = (verification: Gateway.DomainVerification) => {
  const { verifiedAt, method, zone, by } = verification;
  if (verifiedAt === null) return "NOT VERIFIED";
  const how = method === null ? "verified" : `verified by ${METHODS[method]}`;
  const details = [
    ...(zone === null ? [] : [zone]),
    ...(by === null ? [] : [by]),
    Render.when(verifiedAt),
  ];
  return `${how} (${Arr.join(details, ", ")})`;
};

const domainCells = (domain: Gateway.Domain) =>
  domain.kind === "direct"
    ? [domain.id, domain.hostname, "direct", "-", "-", "-", recordsOf(domain.dns), domain.portId]
    : [
        domain.id,
        domain.hostname,
        "http",
        domain.verification.verifiedAt === null ? "NO" : (domain.verification.method ?? "yes"),
        certificateOf(domain),
        domain.dnsWarning === null
          ? "-"
          : `${domain.dnsWarning.detail} Since ${Render.when(domain.dnsWarning.since)}`,
        recordsOf(domain.dns, domain.proxied),
        domain.portId,
      ];

const DOMAIN_HEADERS = [
  "DOMAIN",
  "HOSTNAME",
  "KIND",
  "VERIFIED",
  "CERTIFICATE",
  "DNS",
  "RECORDS",
  "PORT",
];

const resolverOf = (resolver: Gateway.DnsResolver | null) => {
  if (resolver === null) return "-";
  if (resolver.kind === "recursive") {
    const why = resolver.reason === null ? "" : `; asked because ${resolver.reason}`;
    return `recursive resolver ${resolver.server} (may be minutes old${why})`;
  }
  const server = resolver.name === null ? resolver.server : `${resolver.name} (${resolver.server})`;
  return `nameserver ${server}${resolver.zone === null ? "" : ` of ${resolver.zone}`}`;
};

const foundOf = (check: Gateway.DomainCheck) => {
  const stale = check.check === "address" ? "stale" : "no match";
  const shown = [
    ...Arr.map(
      check.found,
      (record) => `${record.type} ${record.value}${record.matches ? "" : ` (${stale})`}`,
    ),
    ...(check.omitted === 0 ? [] : [`and ${check.omitted} more not shown`]),
  ];
  return shown.length === 0 ? "nothing" : Arr.join(shown, ", ");
};

const checkLines = (check: Gateway.DomainCheck) => {
  const stale = Arr.filter(check.found, (record) => !record.matches);
  return [
    `  ${check.check}: ${check.status} at ${check.name}`,
    ...Arr.map(
      Render.fields([
        ["expected", Arr.join(check.expected, ", ")],
        ["found", foundOf(check)],
        ...(check.check === "address" && stale.length > 0
          ? [
              [
                "stale",
                `${Arr.join(
                  Arr.map(stale, (record) => `${record.type} ${record.value}`),
                  ", ",
                )}: point these at this node or remove them`,
              ] as const,
            ]
          : []),
        ["answered by", resolverOf(check.resolver)],
        ...(check.error === null ? [] : [["error", check.error] as const]),
      ]),
      (line) => `    ${line}`,
    ),
  ];
};

const lastCheckLines = (last: Gateway.DomainLastCheck | null) => {
  if (last === null) return ["last check: none yet"];
  return [
    `last check: ${Render.when(last.checkedAt)}`,
    `  ${last.summary}`,
    ...Arr.flatMap(last.checks, checkLines),
    ...(last.warnings.length === 0
      ? []
      : [
          "warnings:",
          ...Arr.map(
            last.warnings,
            (warning) => `  ${warning.code} (${warning.source}): ${warning.detail}`,
          ),
        ]),
  ];
};

const txtRecord = (what: string, record: Gateway.DnsTxtRecord) => [
  `  ${what}:`,
  ...Arr.map(
    Render.fields([
      ["name", record.name],
      ["value", record.value],
    ]),
    (line) => `    ${line}`,
  ),
];

/** The TXT records that would verify a claim that is not, whichever the owner prefers. */
const recordLines = (verification: Gateway.DomainVerification) => [
  "to verify, publish one TXT record:",
  ...txtRecord("this domain only", { name: verification.name, value: verification.value }),
  ...(verification.zoneRecord === null
    ? []
    : txtRecord(
        "the whole zone, for every claim of the organisation beneath it",
        verification.zoneRecord,
      )),
  "or ask someone with Node full: alloco domain verify <domain>",
];

const headlineOf = (domain: Gateway.HttpDomain) => {
  const state =
    domain.verification.verifiedAt === null
      ? "NOT VERIFIED"
      : domain.acmeState === "active"
        ? "ACTIVE"
        : "WAITING FOR DNS";
  return `${state}: ${domain.hostname}`;
};

const httpLines = (domain: Gateway.HttpDomain) => {
  const { dnsWarning } = domain;
  const pairs: ReadonlyArray<readonly [string, string]> = [
    ["domain", domain.id],
    ["port", domain.portId],
    ["verification", verificationOf(domain.verification)],
    ["certificate", certificateOf(domain)],
    ["records", recordsOf(domain.dns, domain.proxied)],
    ...(dnsWarning === null
      ? []
      : [["dns warning", `${dnsWarning.detail} Since ${Render.when(dnsWarning.since)}`] as const]),
  ];
  return [
    headlineOf(domain),
    ...Render.fields(pairs),
    ...lastCheckLines(domain.lastCheck),
    ...(domain.verification.verifiedAt === null ? recordLines(domain.verification) : []),
  ];
};

const directLines = (domain: Gateway.DirectDomain) => [
  `${domain.hostname} (direct)`,
  ...Render.fields([
    ["domain", domain.id],
    ["port", domain.portId],
    ["records", recordsOf(domain.dns)],
  ]),
];

/** Everything a domain's last check found, and what to do about it. */
const domainLines = (domain: Gateway.Domain) =>
  domain.kind === "direct" ? directLines(domain) : httpLines(domain);

/** What a list spells out beneath its table: an HTTP domain not served yet, or warned about. */
const needsAttention = (domain: Gateway.Domain) =>
  domain.kind === "http" &&
  (domain.verification.verifiedAt === null ||
    domain.acmeState === "waiting_for_dns" ||
    (domain.lastCheck?.warnings.length ?? 0) > 0);

const showDomains = Render.answer(Gateway.DomainList, (list) => [
  ...Render.table(DOMAIN_HEADERS, Arr.map(list.domains, domainCells)),
  ...Arr.flatMap(list.domains, (domain) =>
    needsAttention(domain) ? ["", ...domainLines(domain)] : [],
  ),
]);

const showDomain = Render.answer(Gateway.Domain, domainLines);

const domainId = Args.argument("domain", Ids.DomainClaimId, "Domain ID (dom_...)");

export const originLock = Flag.Boolean("origin-lock").pipe(
  Flag.withDescription(
    "Restrict an HTTP domain or the panel to Cloudflare's edge (--origin-lock) or allow direct traffic (--no-origin-lock)",
  ),
);

const provisionDns = Flag.Boolean("provision-dns").pipe(
  Flag.withDescription(
    "Manage an HTTP domain's DNS records at Cloudflare (requires --dns), or delete alloco-managed records (--no-provision-dns); always on for TCP/UDP ports",
  ),
  Flag.optional,
);

const proxied = Flag.Boolean("proxied").pipe(
  Flag.withDescription(
    "Proxy an HTTP domain's managed DNS records through Cloudflare (--proxied) or leave DNS-only (--no-proxied)",
  ),
  Flag.optional,
);

interface DomainSettings {
  readonly dns: Option.Option<Ids.IntegrationId | null>;
  readonly originLock: Option.Option<boolean>;
  readonly provisionDns: Option.Option<boolean>;
  readonly proxied: Option.Option<boolean>;
}

const settingsOf = (given: DomainSettings) => ({
  ...Args.some("dnsIntegrationId", given.dns),
  ...Args.some("originLock", given.originLock),
  ...Args.some("provisionDns", given.provisionDns),
  ...Args.some("proxied", given.proxied),
});

/** `--dns <int_...|none>`, left as it is when omitted. */
export const dnsOrNone = (description: string) =>
  Flag.String("dns").pipe(
    Flag.withMetavar("INTEGRATION"),
    Flag.withDescription(description),
    Flag.mapEffect(Args.orNone(Ids.IntegrationId)),
    Flag.optional,
  );

const domainList = Command.make("list", { unit: Args.unitFlag }, ({ unit }) =>
  Calls.read((api) => api.gateway.listDomains({ params: { unitId: unit } }), showDomains),
).pipe(
  Command.withDescription(
    "List a unit's domains, with what the last DNS check found and which TXT record verifies each one that is not",
  ),
);

const domainShow = Command.make("show", { domain: domainId }, ({ domain }) =>
  Calls.read(
    (api) =>
      Effect.flatMap(Parents.unitOf(api, domain), (unitId) =>
        Effect.flatMap(api.gateway.listDomains({ params: { unitId } }), (list) =>
          Option.match<Gateway.Domain, Effect.Effect<Gateway.Domain, CliExit>>(
            Arr.findFirst(list.domains, (candidate) => candidate.id === domain),
            {
              onNone: () =>
                stop(EXIT.notFound, `error: ${domain} is not one of its unit's domains`),
              onSome: Effect.succeed,
            },
          ),
        ),
      ),
    showDomain,
  ),
).pipe(
  Command.withDescription(
    "Show one domain's verification, certificate and last DNS check: expected against found records, who answered, and warnings",
  ),
);

const domainClaim = Command.make(
  "claim",
  {
    hostname: Args.argument("hostname", Schema.String, "Hostname to claim"),
    unit: Args.unitFlag.pipe(Flag.optional),
    port: Args.flag(
      "port",
      Ids.PortId,
      "Unit port ID (prt_...): an HTTP port, or a published TCP or UDP port",
    ),
    dns: Args.flag(
      "dns",
      Ids.IntegrationId,
      "Cloudflare integration ID (int_...): enables DNS-01 certificates on HTTP ports, and manages A/AAAA records on published TCP/UDP ports (required)",
    ).pipe(Flag.optional),
    originLock: originLock.pipe(Flag.optional),
    provisionDns,
    proxied,
  },
  ({ unit, hostname, port, ...settings }) =>
    Calls.send((api) =>
      Effect.flatMap(
        Option.match(unit, {
          onNone: () => Parents.unitOf(api, port),
          onSome: Effect.succeed,
        }),
        (unitId) =>
          api.gateway.claimDomain({
            params: { unitId },
            payload: { portId: port, hostname, ...settingsOf(settings) },
          }),
      ),
    ).pipe(Effect.flatMap(showDomain)),
).pipe(
  Command.withDescription(
    "Attach a hostname to a unit's port: HTTPS through the gateway for an HTTP port (served once its DNS points here and its ownership is verified), DNS-only A/AAAA records at Cloudflare for a published TCP or UDP port",
  ),
);

const domainUpdate = Command.make(
  "update",
  {
    domain: domainId,
    dns: dnsOrNone(
      "Cloudflare integration (int_...) issuing by DNS-01 or keeping a TCP or UDP port's records, or none for HTTP-01",
    ),
    originLock: originLock.pipe(Flag.optional),
    provisionDns,
    proxied,
  },
  ({ domain, ...settings }) => {
    const payload = settingsOf(settings);
    return Object.keys(payload).length === 0
      ? usage("pass --dns, --[no-]origin-lock, --[no-]provision-dns, or --[no-]proxied")
      : Calls.send((api) =>
          Effect.flatMap(Parents.unitOf(api, domain), (unitId) =>
            api.gateway.updateDomain({
              params: { unitId, domainId: domain },
              payload,
            }),
          ),
        ).pipe(Effect.flatMap(showDomain));
  },
).pipe(
  Command.withDescription(
    "Update a domain's DNS integration, origin lock, or managed DNS settings",
  ),
);

const domainRetry = Command.make("retry", { domain: domainId }, ({ domain }) =>
  Calls.send((api) =>
    Effect.flatMap(Parents.unitOf(api, domain), (unitId) =>
      api.gateway.retryDomain({ params: { unitId, domainId: domain } }),
    ),
  ).pipe(Effect.flatMap(showDomain)),
).pipe(
  Command.withDescription(
    "Check the domain's DNS and ownership now and print what was found (a check that still fails is not an error: read the output), and re-sync managed DNS records at Cloudflare",
  ),
);

const domainVerify = Command.make("verify", { domain: domainId }, ({ domain }) =>
  Calls.send((api) =>
    Effect.flatMap(Parents.unitOf(api, domain), (unitId) =>
      api.gateway.verifyDomain({ params: { unitId, domainId: domain } }),
    ),
  ).pipe(Effect.flatMap(showDomain)),
).pipe(
  Command.withDescription(
    "Mark one claim verified without proof of its TXT record; it is still served only once its DNS points here (Node full)",
  ),
);

const domainRelease = Command.make("release", { domain: domainId }, ({ domain }) =>
  Calls.send((api) =>
    Effect.flatMap(Parents.unitOf(api, domain), (unitId) =>
      api.gateway.releaseDomain({ params: { unitId, domainId: domain } }),
    ),
  ).pipe(Effect.andThen(Render.done(`released ${domain}`, { domainId: domain }))),
).pipe(Command.withDescription("Release a claimed domain from a unit"));

export const domain = Command.make("domain").pipe(
  Command.withDescription(
    "Manage unit hostnames: HTTPS for HTTP ports, DNS records for the rest. A claim is served once its ownership is verified: by its TXT record, the organisation's Cloudflare zone, a zone the organisation proved, an exemption, the node's policy, or by hand on the node",
  ),
  Command.withSubcommands([
    domainList,
    domainShow,
    domainClaim,
    domainUpdate,
    domainRetry,
    domainVerify,
    domainRelease,
  ]),
);

const exemptionText = (verification: Gateway.OrgDomainVerification) => {
  if (verification.exempt === "listed") {
    return `listed: ${Arr.join(verification.exemptHostnames, ", ")}`;
  }
  return verification.exempt;
};

const showOrgVerification = Render.answer(Gateway.OrgDomainVerification, (verification) => [
  ...Render.fields([
    ["organisation", verification.organisationId],
    ["exempt", exemptionText(verification)],
    ["zone record value", verification.zoneRecordValue],
    ["revision", String(verification.revision)],
    ["updated at", Render.when(verification.updatedAt)],
  ]),
  "publish the zone record value as a TXT record at _alloco-verify.<zone apex> to prove the whole zone",
  ...Render.table(
    ["PROVEN ZONE", "VERIFIED AT"],
    Arr.map(verification.zones, (proven) => [proven.zone, Render.when(proven.verifiedAt)]),
    "(no proven zones)",
  ),
]);

const orgVerificationShow = Command.make("show", { org: Args.org }, ({ org }) =>
  Calls.read(
    (api) => api.gateway.getOrgDomainVerification({ params: { orgId: org } }),
    showOrgVerification,
  ),
).pipe(
  Command.withDescription(
    "Show how an organisation's domain claims are verified: its exemption, the zones it proved, and its zone TXT record value",
  ),
);

const hostnames = Flag.String("hostname").pipe(
  Flag.withMetavar("HOSTNAME"),
  Flag.withDescription(
    "Exempt this name and every name beneath it (repeatable; implies --exempt listed)",
  ),
  Flag.atLeast(0),
);

const exemptions = Flag.Literals("exempt", Gateway.DomainExemption.literals).pipe(
  Flag.withDescription(
    "none: claims are verified like anyone's; all: every claim counts as verified; listed: claims of the --hostname names and beneath them do",
  ),
  Flag.optional,
);

const exemptionOf = (
  given: Option.Option<Gateway.DomainExemption>,
  names: ReadonlyArray<string>,
) => {
  const exempt = Option.getOrElse(given, () => (names.length > 0 ? "listed" : undefined));
  if (exempt === undefined) return usage("pass --exempt none|all, or --hostname NAME (repeatable)");
  if (exempt === "listed" && names.length === 0) return usage("--exempt listed needs --hostname");
  if (exempt !== "listed" && names.length > 0) {
    return usage(`--hostname lists names, so it goes with --exempt listed, not ${exempt}`);
  }
  return Effect.succeed(exempt);
};

const orgVerificationSet = Command.make(
  "set",
  {
    org: Args.org,
    exempt: exemptions,
    hostnames,
    revision: Args.revisionFromZero,
  },
  ({ org, exempt, hostnames: names, revision }) =>
    Effect.flatMap(exemptionOf(exempt, names), (chosen) =>
      Calls.revise(
        revision,
        (api) =>
          Effect.map(
            api.gateway.getOrgDomainVerification({ params: { orgId: org } }),
            (read) => read.revision,
          ),
        (api, based) =>
          api.gateway.setOrgDomainVerification({
            params: { orgId: org },
            payload: {
              revision: based,
              exempt: chosen,
              ...(chosen === "listed" ? { exemptHostnames: names } : {}),
            },
          }),
      ).pipe(Effect.flatMap(showOrgVerification)),
    ),
).pipe(
  Command.withDescription(
    "Exempt an organisation's claims from domain verification: all of them, or the --hostname names and beneath them, or none (Node full). Without --revision the current one is read first",
  ),
);

const orgVerificationRevoke = Command.make(
  "revoke-zone",
  {
    zone: Args.argument("zone", Gateway.ZoneName, "Proven zone to revoke, such as example.com"),
    org: Args.orgFlag,
  },
  ({ zone, org }) =>
    Calls.send((api) => api.gateway.revokeProvenZone({ params: { orgId: org, zone } })).pipe(
      Effect.andThen(Render.done(`revoked ${zone}`, { orgId: org, zone })),
    ),
).pipe(
  Command.withDescription(
    "Stop trusting a zone an organisation proved: its claims there need proof again, and others may claim names beneath it (Node full)",
  ),
);

export const orgDomainVerification = Command.make("domain-verification").pipe(
  Command.withDescription(
    "Show or change how an organisation's domain claims are verified: its exemption and the zones it proved",
  ),
  Command.withSubcommands([orgVerificationShow, orgVerificationSet, orgVerificationRevoke]),
);

const showDomainSettings = Render.answer(Gateway.DomainSettings, (settings) =>
  Render.fields([
    ["verification", settings.domainVerification],
    ["dns resolvers", Arr.join(settings.dnsResolvers, ", ")],
    ["revision", String(settings.revision)],
  ]),
);

const domainSettingsGet = Command.make("get", {}, () =>
  Calls.read((api) => api.gateway.getDomainSettings(), showDomainSettings),
).pipe(
  Command.withDescription(
    "Show the node's domain verification policy and the resolvers domain checks fall back to",
  ),
);

const domainSettingsSet = Command.make(
  "set",
  {
    verification: Flag.Literals("verification", Gateway.DomainVerificationPolicy.literals).pipe(
      Flag.withDescription(
        "required: a claim is served once its ownership is established; first_claim_wins: the first claim of a name is served without proof, for a node whose organisations trust one another",
      ),
      Flag.optional,
    ),
    resolvers: Flag.String("resolver").pipe(
      Flag.withMetavar("IP"),
      Flag.withDescription(
        "Recursive resolver a check falls back to when a zone's nameservers cannot be asked (repeatable, 1-4, in order, replaces the list)",
      ),
      Flag.atLeast(0),
    ),
    revision: Args.revision,
  },
  ({ verification, resolvers, revision }) =>
    Option.isNone(verification) && resolvers.length === 0
      ? usage("pass --verification required|first_claim_wins, or --resolver IP (repeatable)")
      : Calls.revise(
          revision,
          (api) => Effect.map(api.gateway.getDomainSettings(), (read) => read.revision),
          (api, based) =>
            api.gateway.updateDomainSettings({
              payload: {
                revision: based,
                ...Args.some("domainVerification", verification),
                ...(resolvers.length === 0 ? {} : { dnsResolvers: resolvers }),
              },
            }),
        ).pipe(Effect.flatMap(showDomainSettings)),
).pipe(
  Command.withDescription(
    "Change how the node verifies domain claims and looks up their DNS; what is left out stays (Node full). Without --revision the current one is read first",
  ),
);

export const domainSettings = Command.make("domain-settings").pipe(
  Command.withDescription("Show or change how the node verifies domain claims"),
  Command.withSubcommands([domainSettingsGet, domainSettingsSet]),
);
