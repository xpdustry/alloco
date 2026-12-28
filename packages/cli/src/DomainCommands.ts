import { ApprovedDomains, Gateway, Ids } from "@alloco/contract";
import * as Arr from "effect/Array";
import { Argument, CliError, Command, Flag } from "effect/cli";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as Calls from "./ApiCalls.ts";
import type * as Client from "./ApiClient.ts";
import * as Args from "./CliArgs.ts";
import { type CliExit, EXIT, stop, usage } from "./CliErrors.ts";
import * as Render from "./CliRender.ts";
import * as Res from "./CliResource.ts";
import * as Parents from "./ResourceParentClient.ts";

const certificateOf = (domain: Gateway.HttpDomain) => {
  if (domain.acmeState === "waiting_for_dns") return "waiting for DNS";
  const { certificate } = domain;
  if (certificate.state === "failed") return `failed: ${certificate.reason ?? "unknown"}`;
  return certificate.state === "pending"
    ? "pending"
    : `active until ${Render.when(certificate.notAfter)}`;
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

const verificationOf = ({ verifiedAt, method, zone, by }: Gateway.DomainVerification) => {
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

const domainCells = (d: Gateway.Domain) =>
  d.kind === "direct"
    ? [d.id, d.hostname, kindOf(d), "-", "-", "-", recordsOf(d.dns), d.portId]
    : [
        d.id,
        d.hostname,
        kindOf(d),
        d.verification.verifiedAt === null ? "NO" : (d.verification.method ?? "yes"),
        certificateOf(d),
        d.dnsWarning === null
          ? "-"
          : `${d.dnsWarning.detail} Since ${Render.when(d.dnsWarning.since)}`,
        recordsOf(d.dns, d.proxied),
        d.portId,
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

const resolverOf = (r: Gateway.DnsResolver | null) => {
  if (r === null) return "-";
  if (r.kind === "recursive") {
    return `recursive resolver ${r.server} (may be minutes old${r.reason === null ? "" : `; asked because ${r.reason}`})`;
  }
  const server = r.name === null ? r.server : `${r.name} (${r.server})`;
  return `nameserver ${server}${r.zone === null ? "" : ` of ${r.zone}`}`;
};

const foundOf = (check: Gateway.DomainCheck) => {
  const stale = check.check === "address" ? "stale" : "no match";
  const shown = [
    ...Arr.map(check.found, (r) => `${r.type} ${r.value}${r.matches ? "" : ` (${stale})`}`),
    ...(check.omitted === 0 ? [] : [`and ${check.omitted} more not shown`]),
  ];
  return shown.length === 0 ? "nothing" : Arr.join(shown, ", ");
};

const checkLines = (check: Gateway.DomainCheck) => {
  const stale = Arr.filter(check.found, (r) => !r.matches);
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
                  Arr.map(stale, (r) => `${r.type} ${r.value}`),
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

const lastCheckLines = (last: Gateway.DomainLastCheck | null) =>
  last === null
    ? ["last check: none yet"]
    : [
        `last check: ${Render.when(last.checkedAt)}`,
        `  ${last.summary}`,
        ...Arr.flatMap(last.checks, checkLines),
        ...(last.warnings.length === 0
          ? []
          : [
              "warnings:",
              ...Arr.map(last.warnings, (w) => `  ${w.code} (${w.source}): ${w.detail}`),
            ]),
      ];

const txtRecord = (what: string, record: Gateway.DnsTxtRecord) => [
  `  ${what}:`,
  ...Arr.map(
    Render.fields([
      ["name", record.name],
      ["value", record.value],
    ]),
    (l) => `    ${l}`,
  ),
];

const recordLines = (v: Gateway.DomainVerification) => [
  "to verify, publish one TXT record:",
  ...txtRecord("this domain only", { name: v.name, value: v.value }),
  ...(v.zoneRecord === null
    ? []
    : txtRecord("the whole zone, for every claim of the organisation beneath it", v.zoneRecord)),
  "or ask someone with node.settings: alloco domain verify <domain>",
];

const headlineOf = (d: Gateway.HttpDomain) => {
  const state =
    d.verification.verifiedAt === null
      ? "NOT VERIFIED"
      : d.acmeState === "active"
        ? "ACTIVE"
        : "WAITING FOR DNS";
  return `${state}: ${d.hostname}${d.primary ? " (primary)" : ""}`;
};

const httpLines = (d: Gateway.HttpDomain) => [
  headlineOf(d),
  ...Render.fields([
    ["domain", d.id],
    ["port", d.portId],
    ...(d.redirect === null
      ? []
      : [
          [
            "redirect",
            `${d.redirect.status} to ${d.redirect.to}${d.redirect.preservePath ? " (keeping path and query)" : ""}`,
          ] as const,
        ]),
    ...Arr.map(
      d.routes,
      (r) =>
        [
          "route",
          `${r.path} to ${r.portId} of ${r.unitId}${r.stripPrefix ? ", prefix stripped" : ""}`,
        ] as const,
    ),
    ["verification", verificationOf(d.verification)],
    ["certificate", certificateOf(d)],
    ["records", recordsOf(d.dns, d.proxied)],
    ...(d.dnsWarning === null
      ? []
      : [
          [
            "dns warning",
            `${d.dnsWarning.detail} Since ${Render.when(d.dnsWarning.since)}`,
          ] as const,
        ]),
  ]),
  ...lastCheckLines(d.lastCheck),
  ...(d.verification.verifiedAt === null ? recordLines(d.verification) : []),
];

const domainLines = (d: Gateway.Domain) =>
  d.kind === "direct"
    ? [
        `${d.hostname} (${d.primary ? "direct, primary" : "direct"})`,
        ...Render.fields([
          ["domain", d.id],
          ["port", d.portId],
          ["records", recordsOf(d.dns)],
        ]),
      ]
    : httpLines(d);

const needsAttention = (d: Gateway.Domain) =>
  d.kind === "http" &&
  (d.verification.verifiedAt === null ||
    d.acmeState === "waiting_for_dns" ||
    (d.lastCheck?.warnings.length ?? 0) > 0);

const showDomains = Render.tableAnswer(
  Gateway.DomainList,
  DOMAIN_HEADERS,
  (l) => l.domains,
  domainCells,
  {
    footer: (l) =>
      Arr.flatMap(l.domains, (d) => (needsAttention(d) ? ["", ...domainLines(d)] : [])),
  },
);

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

const settingsOf = (given: DomainSettings) =>
  Args.pickSome({
    dnsIntegrationId: given.dns,
    originLock: given.originLock,
    provisionDns: given.provisionDns,
    proxied: given.proxied,
  });

export const dnsOrNone = (description: string) =>
  Flag.String("dns").pipe(
    Flag.withMetavar("INTEGRATION"),
    Flag.withDescription(description),
    Flag.mapEffect(Args.orNone(Ids.IntegrationId, "--dns")),
    Flag.optional,
  );

const findDomain = (api: Client.V1, unitId: Ids.UnitId, domain: Ids.DomainClaimId) =>
  Effect.flatMap(api.gateway.listDomains({ params: { unitId } }), (list) =>
    Option.match<Gateway.Domain, Effect.Effect<Gateway.Domain, CliExit>>(
      Arr.findFirst(list.domains, (c) => c.id === domain),
      {
        onNone: () => stop(EXIT.notFound, `error: ${domain} is not one of its unit's domains`),
        onSome: Effect.succeed,
      },
    ),
  );

export const domain = Res.group(
  "domain",
  "Manage unit hostnames: HTTPS for HTTP ports, DNS records for the rest. A claim is served once its ownership is verified: by its TXT record, the organisation's Cloudflare zone, a zone the organisation proved, a domain approved for the organisation, or by hand on the node",
  [
    Res.readCmd(
      "list",
      "List a unit's domains, with what the last DNS check found and which TXT record verifies each one that is not",
      { unit: Args.unitFlag },
      (api, { unit }) => api.gateway.listDomains({ params: { unitId: unit } }),
      showDomains,
    ),
    Res.readCmd(
      "show",
      "Show one domain's verification, certificate and last DNS check: expected against found records, who answered, and warnings",
      { domain: domainId },
      (api, { domain }) =>
        Effect.flatMap(Parents.unitOf(api, domain), (unitId) => findDomain(api, unitId, domain)),
      showDomain,
    ),
    Command.make(
      "claim",
      {
        hostname: Args.argument("hostname", Schema.String, "Hostname to claim"),
        unit: Args.unitFlag.pipe(Flag.optional),
        port: Args.flag(
          "port",
          Ids.PortId,
          "Unit port ID (prt_...): an HTTP port, or a published TCP or UDP port",
        ),
        dns: Args.optFlag(
          "dns",
          Ids.IntegrationId,
          "Cloudflare integration ID (int_...): enables DNS-01 certificates on HTTP ports; required on published TCP/UDP ports, whose A/AAAA records it manages",
        ),
        originLock: originLock.pipe(Flag.optional),
        provisionDns,
        proxied,
        ...redirectFlags,
        routes: routeFlag,
      },
      ({ unit, hostname, port, redirect, redirectStatus, preservePath, routes, ...settings }) =>
        Effect.flatMap(
          redirectOfFlags({ redirect, redirectStatus, preservePath }, null),
          (routing) =>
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
    ),
    Command.make(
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
        clearRoutes: Args.boolFlag(
          "clear-routes",
          "Remove every path route: the domain's own port answers every path",
        ),
        primary: Args.boolFlag(
          "primary",
          "Make this exact hostname the primary domain (ALLOCO_DOMAIN, and ALLOCO_URL for an HTTP domain), read on the server's next start",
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
        if (clearRoutes && routes.length > 0)
          return usage("pass --route or --clear-routes, not both");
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
                ? Effect.map(findDomain(api, unitId, domain), (f) =>
                    f.kind === "http" ? f.redirect : null,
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
    ),
    Res.sendCmd(
      "retry",
      "Check the domain's DNS and ownership now and print what was found (a check that still fails is not an error: read the output), and re-sync managed DNS records at Cloudflare",
      { domain: domainId },
      (api, { domain }) =>
        Effect.flatMap(Parents.unitOf(api, domain), (unitId) =>
          api.gateway.retryDomain({ params: { unitId, domainId: domain } }),
        ),
      showDomain,
    ),
    Res.sendCmd(
      "verify",
      "Mark one claim verified without proof of its TXT record; it is still served only once its DNS points here (node.settings)",
      { domain: domainId },
      (api, { domain }) =>
        Effect.flatMap(Parents.unitOf(api, domain), (unitId) =>
          api.gateway.verifyDomain({ params: { unitId, domainId: domain } }),
        ),
      showDomain,
    ),
    Res.deleteCmd(
      "release",
      "Release a claimed domain from a unit",
      { domain: domainId },
      (api, { domain }) =>
        Effect.flatMap(Parents.unitOf(api, domain), (unitId) =>
          api.gateway.releaseDomain({ params: { unitId, domainId: domain } }),
        ),
      ({ domain }) => [`released ${domain}`, { domainId: domain }],
    ),
  ],
);

const showOrgVerification = Render.answer(Gateway.OrgDomainVerification, (v) => [
  ...Render.fields([
    ["organisation", v.organisationId],
    ["approved domains", Arr.join(v.approvedDomains, ", ") || "(none)"],
    ["zone record value", v.zoneRecordValue],
    ["revision", String(v.revision)],
    ["updated at", Render.when(v.updatedAt)],
  ]),
  "publish the zone record value as a TXT record at _alloco-verify.<zone apex> to prove the whole zone",
  ...Render.table(
    ["PROVEN ZONE", "VERIFIED AT"],
    Arr.map(v.zones, (p) => [p.zone, Render.when(p.verifiedAt)]),
    "(no proven zones)",
  ),
]);

export const orgDomainVerification = Res.group(
  "domain-verification",
  "Show how an organisation's domain claims are verified, or revoke a zone it proved",
  [
    Res.readCmd(
      "show",
      "Show how an organisation's domain claims are verified: the domains approved for it, the zones it proved, and its zone TXT record value",
      { org: Args.org },
      (api, { org }) => api.gateway.getOrgDomainVerification({ params: { orgId: org } }),
      showOrgVerification,
    ),
    Res.deleteCmd(
      "revoke-zone",
      "Stop trusting a zone an organisation proved: its claims there need proof again, and others may claim names beneath it (node.settings)",
      {
        zone: Args.argument("zone", Gateway.ZoneName, "Proven zone to revoke, such as example.com"),
        org: Args.orgFlag,
      },
      (api, { zone, org }) => api.gateway.revokeProvenZone({ params: { orgId: org, zone } }),
      ({ org, zone }) => [`revoked ${zone}`, { orgId: org, zone }],
    ),
  ],
);

const showApproved = Render.tableAnswer(
  Gateway.OrgDomainVerification,
  ["APPROVED DOMAIN"],
  (v) => v.approvedDomains,
  (hostname) => [hostname],
  { empty: "(no approved domains)" },
);

const approvedNames = (verb: string) =>
  Argument.String("hostname").pipe(
    Argument.withDescription(
      `Domain to ${verb}: example.org for that name alone, *.example.org for every name beneath it`,
    ),
    Argument.atLeast(1),
  );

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

export const orgApprovedDomains = Res.group(
  "approved-domains",
  "List or change the domains approved for an organisation, whose claims skip ownership verification",
  [
    Res.readCmd(
      "list",
      "List the domains approved for an organisation",
      { org: Args.org },
      (api, { org }) => api.gateway.getOrgDomainVerification({ params: { orgId: org } }),
      showApproved,
    ),
    Command.make(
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
    ),
    Command.make(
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
    ),
  ],
);

const showDomainSettings = Render.fieldsAnswer(Gateway.DomainSettings, (s) => [
  ["dns resolvers", Arr.join(s.dnsResolvers, ", ")],
  ["revision", String(s.revision)],
]);

export const domainSettings = Res.group(
  "domain-settings",
  "Show or change how the node looks up the DNS of domain claims",
  [
    Res.readCmd(
      "get",
      "Show the resolvers domain checks fall back to",
      {},
      (api) => api.gateway.getDomainSettings(),
      showDomainSettings,
    ),
    Res.revisedCmd(
      "set",
      "Change the resolvers domain checks fall back to (node.settings). Without --revision the current one is read first",
      {
        resolvers: Flag.String("resolver").pipe(
          Flag.withMetavar("IP"),
          Flag.withDescription(
            "Recursive resolver a check falls back to when a zone's nameservers cannot be asked (repeatable, 1-4, in order, replaces the list)",
          ),
          Flag.atLeast(1),
        ),
      },
      (api) => Effect.map(api.gateway.getDomainSettings(), (r) => r.revision),
      (api, { resolvers }, revision) =>
        api.gateway.updateDomainSettings({ payload: { revision, dnsResolvers: resolvers } }),
      showDomainSettings,
    ),
  ],
);
