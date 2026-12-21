import { Gateway, Ids } from "@alloco/contract";
import { ApprovedDomains } from "@alloco/contract/pure";
import * as Arr from "effect/Array";
import { Argument, CliError, Command, Flag } from "effect/cli";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as Args from "./Args.ts";
import * as Calls from "./Calls.ts";
import type * as Client from "./Client.ts";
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
  org_override: "a domain the node approved for the organisation",
  first_claim: "the former first_claim_wins policy",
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

const kindOf = (domain: Gateway.Domain) =>
  domain.primary ? `${domain.kind} (primary)` : domain.kind;

const domainCells = (domain: Gateway.Domain) =>
  domain.kind === "direct"
    ? [
        domain.id,
        domain.hostname,
        kindOf(domain),
        "-",
        "-",
        "-",
        recordsOf(domain.dns),
        domain.portId,
      ]
    : [
        domain.id,
        domain.hostname,
        kindOf(domain),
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
  "or ask someone with node.settings: alloco domain verify <domain>",
];

const headlineOf = (domain: Gateway.HttpDomain) => {
  const state =
    domain.verification.verifiedAt === null
      ? "NOT VERIFIED"
      : domain.acmeState === "active"
        ? "ACTIVE"
        : "WAITING FOR DNS";
  return `${state}: ${domain.hostname}${domain.primary ? " (primary)" : ""}`;
};

const redirectOf = (redirect: Gateway.DomainRedirect) =>
  `${redirect.status} to ${redirect.to}${redirect.preservePath ? " (keeping path and query)" : ""}`;

const routeOf = (route: Gateway.DomainRoute) =>
  `${route.path} to ${route.portId} of ${route.unitId}${route.stripPrefix ? ", prefix stripped" : ""}`;

const httpLines = (domain: Gateway.HttpDomain) => {
  const { dnsWarning } = domain;
  const pairs: ReadonlyArray<readonly [string, string]> = [
    ["domain", domain.id],
    ["port", domain.portId],
    ...(domain.redirect === null ? [] : [["redirect", redirectOf(domain.redirect)] as const]),
    ...Arr.map(domain.routes, (route) => ["route", routeOf(route)] as const),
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
  `${domain.hostname} (${domain.primary ? "direct, primary" : "direct"})`,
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

const ROUTE = /^(?<path>\/[^=]*)=(?<port>[^:]+)(?<strip>:strip)?$/u;

const routeFlag = Flag.String("route").pipe(
  Flag.withMetavar("PATH=PORT[:strip]"),
  Flag.withDescription(
    "Send an HTTP domain's requests under PATH (such as /api/*) to the HTTP port PORT (prt_...) of a unit of the same organisation, the prefix removed with :strip (repeatable; the longest prefix wins, the rest stays on the domain's own port; replaces every route)",
  ),
  Flag.mapEffect((given) => {
    const { path, port, strip } = ROUTE.exec(given)?.groups ?? {};
    return path === undefined || port === undefined
      ? Effect.fail(
          CliError.ValidationError.make({
            message: `--route ${given}: expected PATH=PORT or PATH=PORT:strip, such as /api/*=prt_...:strip`,
          }),
        )
      : Effect.map(Args.parse(Ids.PortId)(port), (portId) => ({
          path,
          portId,
          stripPrefix: strip !== undefined,
        }));
  }),
  Flag.atLeast(0),
);

const redirectFlags = {
  redirect: Flag.String("redirect").pipe(
    Flag.withMetavar("URL"),
    Flag.withDescription(
      "Answer every request to an HTTP domain with a redirect to URL (https://...) instead of proxying to its port; none proxies again",
    ),
    Flag.optional,
  ),
  redirectStatus: Flag.Int("redirect-status").pipe(
    Flag.withDescription(
      "301 or 308 (permanent), 302 or 307 (temporary); 307 and 308 keep the method. Default 308",
    ),
    Flag.mapEffect(Args.parse(Gateway.RedirectStatus, "--redirect-status")),
    Flag.optional,
  ),
  preservePath: Flag.Boolean("preserve-path").pipe(
    Flag.withDescription(
      "Append the request's path and query to the redirect URL (--preserve-path, the default) or always redirect to the URL itself (--no-preserve-path)",
    ),
    Flag.optional,
  ),
};

interface RedirectGiven {
  readonly redirect: Option.Option<string>;
  readonly redirectStatus: Option.Option<Gateway.RedirectStatus>;
  readonly preservePath: Option.Option<boolean>;
}

/**
 * The redirect the flags ask for, on top of the domain's `current` one: left out when no flag is
 * given, `null` for `--redirect none`.
 */
const redirectOfFlags = (given: RedirectGiven, current: Gateway.DomainRedirect | null) => {
  if (
    Option.isNone(given.redirect) &&
    Option.isNone(given.redirectStatus) &&
    Option.isNone(given.preservePath)
  ) {
    return Effect.succeed({});
  }
  if (Option.getOrUndefined(given.redirect) === "none") {
    return Option.isSome(given.redirectStatus) || Option.isSome(given.preservePath)
      ? usage("--redirect none takes no --redirect-status or --[no-]preserve-path")
      : Effect.succeed({ redirect: null });
  }
  const to = Option.getOrElse(given.redirect, () => current?.to);
  if (to === undefined)
    return usage("--redirect-status and --[no-]preserve-path need --redirect URL");
  return Effect.succeed({
    redirect: {
      to,
      status: Option.getOrElse(given.redirectStatus, () => current?.status ?? 308),
      preservePath: Option.getOrElse(given.preservePath, () => current?.preservePath ?? true),
    },
  });
};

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
    Flag.mapEffect(Args.orNone(Ids.IntegrationId, "--dns")),
    Flag.optional,
  );

const domainList = Command.make("list", { unit: Args.unitFlag }, ({ unit }) =>
  Calls.read((api) => api.gateway.listDomains({ params: { unitId: unit } }), showDomains),
).pipe(
  Command.withDescription(
    "List a unit's domains, with what the last DNS check found and which TXT record verifies each one that is not",
  ),
);

const findDomain = (api: Client.V1, unitId: Ids.UnitId, domain: Ids.DomainClaimId) =>
  Effect.flatMap(api.gateway.listDomains({ params: { unitId } }), (list) =>
    Option.match<Gateway.Domain, Effect.Effect<Gateway.Domain, CliExit>>(
      Arr.findFirst(list.domains, (candidate) => candidate.id === domain),
      {
        onNone: () => stop(EXIT.notFound, `error: ${domain} is not one of its unit's domains`),
        onSome: Effect.succeed,
      },
    ),
  );

const domainShow = Command.make("show", { domain: domainId }, ({ domain }) =>
  Calls.read(
    (api) =>
      Effect.flatMap(Parents.unitOf(api, domain), (unitId) => findDomain(api, unitId, domain)),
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
      "Cloudflare integration ID (int_...): enables DNS-01 certificates on HTTP ports; required on published TCP/UDP ports, whose A/AAAA records it manages",
    ).pipe(Flag.optional),
    originLock: originLock.pipe(Flag.optional),
    provisionDns,
    proxied,
    ...redirectFlags,
    routes: routeFlag,
  },
  ({ unit, hostname, port, redirect, redirectStatus, preservePath, routes, ...settings }) =>
    Effect.flatMap(redirectOfFlags({ redirect, redirectStatus, preservePath }, null), (routing) =>
      Calls.send((api) =>
        Effect.flatMap(
          Option.match(unit, {
            onNone: () => Parents.unitOf(api, port),
            onSome: Effect.succeed,
          }),
          (unitId) =>
            api.gateway.claimDomain({
              params: { unitId },
              payload: {
                portId: port,
                hostname,
                ...settingsOf(settings),
                ...routing,
                ...(routes.length === 0 ? {} : { routes }),
              },
            }),
        ),
      ).pipe(Effect.flatMap(showDomain)),
    ),
).pipe(
  Command.withDescription(
    "Attach a hostname to a unit's port: HTTPS through the gateway for an HTTP port (served once its DNS points here and its ownership is verified), DNS-only A/AAAA records at Cloudflare for a published TCP or UDP port. An HTTP domain may instead redirect (--redirect), or send path prefixes to other HTTP ports (--route)",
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
    ...redirectFlags,
    routes: routeFlag,
    clearRoutes: Flag.Boolean("clear-routes").pipe(
      Flag.withDescription("Remove every path route: the domain's own port answers every path"),
      Flag.withDefault(false),
    ),
    primary: Flag.Boolean("primary").pipe(
      Flag.withDescription(
        "Make this exact hostname the primary domain (ALLOCO_DOMAIN, and ALLOCO_URL for an HTTP domain), read on the server's next start",
      ),
      Flag.withDefault(false),
    ),
  },
  ({
    domain,
    redirect,
    redirectStatus,
    preservePath,
    routes,
    clearRoutes,
    primary,
    ...settings
  }) => {
    const given = { redirect, redirectStatus, preservePath };
    const touchesRedirect =
      Option.isSome(redirect) || Option.isSome(redirectStatus) || Option.isSome(preservePath);
    const routing =
      routes.length > 0 ? { routes } : clearRoutes ? { routes: [] as const } : ({} as const);
    if (clearRoutes && routes.length > 0) return usage("pass --route or --clear-routes, not both");
    if (
      !touchesRedirect &&
      !primary &&
      Object.keys(settingsOf(settings)).length === 0 &&
      !("routes" in routing)
    ) {
      return usage(
        "pass --dns, --[no-]origin-lock, --[no-]provision-dns, --[no-]proxied, --redirect, --route, --clear-routes, or --primary",
      );
    }
    return Calls.send((api) =>
      Effect.flatMap(Parents.unitOf(api, domain), (unitId) =>
        Effect.flatMap(
          touchesRedirect && Option.isNone(redirect)
            ? Effect.map(findDomain(api, unitId, domain), (found) =>
                found.kind === "http" ? found.redirect : null,
              )
            : Effect.succeed(null),
          (current) =>
            Effect.flatMap(redirectOfFlags(given, current), (redirected) =>
              api.gateway.updateDomain({
                params: { unitId, domainId: domain },
                payload: {
                  ...settingsOf(settings),
                  ...redirected,
                  ...routing,
                  ...(primary ? { primary: true as const } : {}),
                },
              }),
            ),
        ),
      ),
    ).pipe(Effect.flatMap(showDomain));
  },
).pipe(
  Command.withDescription(
    "Update a domain's DNS integration, origin lock, managed DNS settings, redirect, or path routes, or make it its server's primary domain; what is left out stays",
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
    "Mark one claim verified without proof of its TXT record; it is still served only once its DNS points here (node.settings)",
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
    "Manage unit hostnames: HTTPS for HTTP ports, DNS records for the rest. A claim is served once its ownership is verified: by its TXT record, the organisation's Cloudflare zone, a zone the organisation proved, a domain approved for the organisation, or by hand on the node",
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

const showOrgVerification = Render.answer(Gateway.OrgDomainVerification, (verification) => [
  ...Render.fields([
    ["organisation", verification.organisationId],
    ["approved domains", Arr.join(verification.approvedDomains, ", ") || "(none)"],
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
    "Show how an organisation's domain claims are verified: the domains approved for it, the zones it proved, and its zone TXT record value",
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
    "Stop trusting a zone an organisation proved: its claims there need proof again, and others may claim names beneath it (node.settings)",
  ),
);

export const orgDomainVerification = Command.make("domain-verification").pipe(
  Command.withDescription(
    "Show how an organisation's domain claims are verified, or revoke a zone it proved",
  ),
  Command.withSubcommands([orgVerificationShow, orgVerificationRevoke]),
);

const showApproved = Render.answer(Gateway.OrgDomainVerification, (verification) =>
  Render.table(
    ["APPROVED DOMAIN"],
    Arr.map(verification.approvedDomains, (hostname) => [hostname]),
    "(no approved domains)",
  ),
);

const approvedList = Command.make("list", { org: Args.org }, ({ org }) =>
  Calls.read(
    (api) => api.gateway.getOrgDomainVerification({ params: { orgId: org } }),
    showApproved,
  ),
).pipe(Command.withDescription("List the domains approved for an organisation"));

const approvedNames = (verb: string) =>
  Argument.String("hostname").pipe(
    Argument.withDescription(
      `Domain to ${verb}: example.org for that name alone, *.example.org for every name beneath it`,
    ),
    Argument.atLeast(1),
  );

/**
 * Reads the organisation's approved domains, and saves `change` of them against the revision read;
 * a change to none is sent nowhere, and says `unchanged`.
 */
const reviseApproved = (
  org: Ids.OrgId,
  unchanged: string,
  change: (
    approved: ReadonlyArray<string>,
  ) => Effect.Effect<Option.Option<ReadonlyArray<string>>, CliExit>,
) =>
  Calls.send((api) =>
    Effect.flatMap(api.gateway.getOrgDomainVerification({ params: { orgId: org } }), (read) =>
      Effect.flatMap(
        change(read.approvedDomains),
        Option.match({
          onNone: () => Effect.succeedNone,
          onSome: (approvedDomains) =>
            Effect.asSome(
              api.gateway.setOrgDomainVerification({
                params: { orgId: org },
                payload: { revision: read.revision, approvedDomains },
              }),
            ),
        }),
      ),
    ),
  ).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Render.done(unchanged, { orgId: org, changed: false }),
        onSome: showApproved,
      }),
    ),
  );

const approvedAdd = Command.make(
  "add",
  { hostnames: approvedNames("approve"), org: Args.orgFlag },
  ({ hostnames: names, org }) => {
    const added = Arr.dedupe(Arr.map(names, ApprovedDomains.normalize));
    return reviseApproved(
      org,
      `already approved for ${org}: ${Arr.join(added, ", ")}`,
      (approved) => {
        const fresh = Arr.filter(added, (name) => !approved.includes(name));
        return Effect.succeed(
          fresh.length === 0 ? Option.none() : Option.some([...approved, ...fresh]),
        );
      },
    );
  },
).pipe(
  Command.withDescription(
    "Approve domains for an organisation: its claims of them are verified at once, without a TXT record (node.settings)",
  ),
);

const approvedRemove = Command.make(
  "remove",
  { hostnames: approvedNames("stop approving"), org: Args.orgFlag },
  ({ hostnames: names, org }) =>
    reviseApproved(org, "", (approved) => {
      const gone = Arr.map(names, ApprovedDomains.normalize);
      const missing = Arr.filter(gone, (name) => !approved.includes(name));
      return missing.length > 0
        ? usage(`not approved for ${org}: ${Arr.join(missing, ", ")}`)
        : Effect.succeedSome(Arr.filter(approved, (name) => !gone.includes(name)));
    }),
).pipe(
  Command.withDescription(
    "Stop approving domains for an organisation; claims already verified through them stay verified (node.settings)",
  ),
);

export const orgApprovedDomains = Command.make("approved-domains").pipe(
  Command.withDescription(
    "List or change the domains approved for an organisation, whose claims skip ownership verification",
  ),
  Command.withSubcommands([approvedList, approvedAdd, approvedRemove]),
);

const showDomainSettings = Render.answer(Gateway.DomainSettings, (settings) =>
  Render.fields([
    ["dns resolvers", Arr.join(settings.dnsResolvers, ", ")],
    ["revision", String(settings.revision)],
  ]),
);

const domainSettingsGet = Command.make("get", {}, () =>
  Calls.read((api) => api.gateway.getDomainSettings(), showDomainSettings),
).pipe(Command.withDescription("Show the resolvers domain checks fall back to"));

const domainSettingsSet = Command.make(
  "set",
  {
    resolvers: Flag.String("resolver").pipe(
      Flag.withMetavar("IP"),
      Flag.withDescription(
        "Recursive resolver a check falls back to when a zone's nameservers cannot be asked (repeatable, 1-4, in order, replaces the list)",
      ),
      Flag.atLeast(1),
    ),
    revision: Args.revision,
  },
  ({ resolvers, revision }) =>
    Calls.revise(
      revision,
      (api) => Effect.map(api.gateway.getDomainSettings(), (read) => read.revision),
      (api, based) =>
        api.gateway.updateDomainSettings({
          payload: { revision: based, dnsResolvers: resolvers },
        }),
    ).pipe(Effect.flatMap(showDomainSettings)),
).pipe(
  Command.withDescription(
    "Change the resolvers domain checks fall back to (node.settings). Without --revision the current one is read first",
  ),
);

export const domainSettings = Command.make("domain-settings").pipe(
  Command.withDescription("Show or change how the node looks up the DNS of domain claims"),
  Command.withSubcommands([domainSettingsGet, domainSettingsSet]),
);
