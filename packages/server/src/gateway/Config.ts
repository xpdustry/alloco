/** Pure Caddy JSON config renderer; deterministic output prevents spurious reloads. */
import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import * as Crypto from "#crypto/Crypto.ts";

import * as Identity from "./Identity.ts";

export type AcmeState = "waiting_for_dns" | "active";

export interface DomainRoute {
  readonly hostname: string;
  /** Static bridge IP from SQLite, never a container name or engine-assigned IP. */
  readonly upstream: { readonly ip: string; readonly port: number };
  readonly acmeState: AcmeState;
  /** Cloudflare `Zone:DNS:Edit` token for DNS-01 challenges, decrypted immediately before rendering. */
  readonly dnsToken: Redacted.Redacted<string> | null;
  /** Rejects non-Cloudflare client IPs with 403. */
  readonly originLock: boolean;
}

export interface Desired {
  /** Embedded via `Identity.marker` so `CaddySync` can verify gateway ownership. */
  readonly installation: string;
  readonly adminSocket: string;
  readonly panel: {
    readonly hostname: string | null;
    readonly port: number;
    /** Per-boot shared secret Caddy attaches to panel requests so alloco trusts `X-Alloco-Client-Ip`. */
    readonly proxyToken?: Redacted.Redacted<string> | undefined;
  };
  /** Cloudflare edge CIDRs (IPv4 and IPv6); empty if never fetched. */
  readonly cloudflare: ReadonlyArray<string>;
  readonly domains: ReadonlyArray<DomainRoute>;
  readonly accessLog: string;
  readonly tlsLog: string;
}

export interface Rendered {
  /** Canonical JSON; kept redacted because it embeds DNS-01 tokens. */
  readonly json: Redacted.Redacted<string>;
  /** SHA-256 hex digest of `json`. */
  readonly hash: string;
}

/** Where the node and the gateway container both see the gateway's log directory. */
export const LOG_DIR = "/var/log/alloco/gateway";
export const ACCESS_LOG = `${LOG_DIR}/access.log`;
export const TLS_LOG = `${LOG_DIR}/tls.log`;
export const PROXY_TOKEN_HEADER = "X-Alloco-Proxy";
export const CLIENT_IP_HEADER = "X-Alloco-Client-Ip";

const SERVER = "alloco";
/** Caddy names per-server access loggers `http.log.access.<default_logger_name>`. */
const ACCESS_LOGGER = `http.log.access.${SERVER}`;
const TLS_LOGGER = "tls";
const CF_HEADER = "CF-Connecting-IP";
/** Caddy writes 0600 by default: a log shipper running as another user reads them. */
const LOG_MODE = "0644";
/** Grace period before Caddy closes open WebSockets after a config reload. */
const STREAM_CLOSE_DELAY = "24h";

type Json = Readonly<Record<string, unknown>>;

const isObject = (value: unknown): value is Json =>
  Predicate.isReadonlyObject(value) && !Arr.isArray(value);

const byKey = Order.mapInput(Order.String, ([key]: readonly [string, unknown]) => key);

const sortKeys = (_key: string, field: unknown): unknown =>
  isObject(field) ? Record.fromEntries(Arr.sort(Record.toEntries(field), byKey)) : field;

export const canonical = (value: unknown): string =>
  // oxlint-disable-next-line effecttsgo/global-json -- plain acyclic data built here; stringify cannot throw on it.
  JSON.stringify(value, sortKeys);

const notFromCloudflare = (cloudflare: ReadonlyArray<string>): ReadonlyArray<Json> =>
  cloudflare.length === 0 ? [] : [{ not: [{ remote_ip: { ranges: cloudflare } }] }];

/** Strips `CF-Connecting-IP` from non-Cloudflare peers so clients cannot spoof it. */
const stripForged = (cloudflare: ReadonlyArray<string>): Json => ({
  ...(cloudflare.length === 0 ? {} : { match: notFromCloudflare(cloudflare) }),
  handle: [{ handler: "headers", request: { delete: [CF_HEADER] } }],
});

/** Client-IP and proxy headers stripped before proxying (Caddy rewrites `X-Forwarded-*` itself, not these). */
const FORGEABLE = ["X-Real-IP", "Forwarded", PROXY_TOKEN_HEADER, CLIENT_IP_HEADER] as const;

const proxyTo = (
  dial: string,
  requestHeaders: Readonly<Record<string, ReadonlyArray<string>>> = {},
): Json => ({
  handler: "reverse_proxy",
  upstreams: [{ dial }],
  stream_close_delay: STREAM_CLOSE_DELAY,
  headers: {
    request: {
      delete: Arr.filter(FORGEABLE, (name) => !Object.hasOwn(requestHeaders, name)),
      ...(Object.keys(requestHeaders).length === 0 ? {} : { set: requestHeaders }),
    },
  },
});

/** Fails closed (403) when Cloudflare CIDRs are empty so origin-locked domains never open up. */
const originLock = (domain: DomainRoute, cloudflare: ReadonlyArray<string>): Json => ({
  match: [
    {
      host: [domain.hostname],
      ...(cloudflare.length === 0 ? {} : { not: [{ remote_ip: { ranges: cloudflare } }] }),
    },
  ],
  handle: [{ handler: "static_response", status_code: 403, close: true }],
  terminal: true,
});

const tenantRoutes = (desired: Desired, domain: DomainRoute): ReadonlyArray<Json> => {
  const route: Json = {
    match: [{ host: [domain.hostname] }],
    handle: [proxyTo(`${domain.upstream.ip}:${domain.upstream.port}`)],
    terminal: true,
  };
  return domain.originLock ? [originLock(domain, desired.cloudflare), route] : [route];
};

const dnsPolicy = (domain: DomainRoute, token: Redacted.Redacted<string>): Json => ({
  subjects: [domain.hostname],
  issuers: [
    {
      module: "acme",
      challenges: {
        dns: { provider: { name: "cloudflare", api_token: Redacted.value(token) } },
      },
    },
  ],
});

/** Orders exact hostnames before wildcards so a wildcard route never shadows an exact claim. */
const routeOrder = Order.combine(
  Order.mapInput(Order.Boolean, (domain: DomainRoute) => domain.hostname.startsWith("*.")),
  Order.mapInput(Order.String, (domain: DomainRoute) => domain.hostname),
);

/** Excludes `waiting_for_dns` domains so Caddy never spends ACME rate limits before DNS is ready. */
const servedDomains = (desired: Desired): ReadonlyArray<DomainRoute> =>
  Arr.sort(
    Arr.filter(
      desired.domains,
      (domain) => domain.acmeState === "active" && domain.hostname !== desired.panel.hostname,
    ),
    routeOrder,
  );

export const servedHostnames = (desired: Desired): ReadonlyArray<string> => [
  ...(desired.panel.hostname === null ? [] : [desired.panel.hostname]),
  ...Arr.map(servedDomains(desired), (domain) => domain.hostname),
];

export const render = (desired: Desired): Rendered => {
  const served = servedDomains(desired);
  const { cloudflare, panel } = desired;
  const panelHeaders =
    panel.proxyToken === undefined
      ? undefined
      : {
          [PROXY_TOKEN_HEADER]: [Redacted.value(panel.proxyToken)],
          [CLIENT_IP_HEADER]: ["{http.vars.client_ip}"],
        };
  const panelRoute: ReadonlyArray<Json> =
    panel.hostname === null
      ? []
      : [
          {
            match: [{ host: [panel.hostname] }],
            handle: [proxyTo(`127.0.0.1:${panel.port}`, panelHeaders)],
            terminal: true,
          },
        ];
  const policies = Arr.flatMap(served, (domain) =>
    domain.dnsToken === null ? [] : [dnsPolicy(domain, domain.dnsToken)],
  );
  const apps: Json = {
    http: {
      servers: {
        [SERVER]: {
          listen: [":443"],
          routes: [
            stripForged(cloudflare),
            ...panelRoute,
            ...Arr.flatMap(served, (domain) => tenantRoutes(desired, domain)),
          ],
          logs: { default_logger_name: SERVER },
          ...(cloudflare.length === 0
            ? {}
            : {
                trusted_proxies: { source: "static", ranges: cloudflare },
                client_ip_headers: [CF_HEADER],
              }),
        },
      },
    },
    ...(policies.length === 0 ? {} : { tls: { automation: { policies } } }),
  };
  const config = {
    admin: { listen: `unix/${desired.adminSocket}`, "@id": Identity.marker(desired.installation) },
    logging: {
      logs: {
        default: { exclude: [ACCESS_LOGGER] },
        [SERVER]: {
          writer: { output: "file", filename: desired.accessLog, mode: LOG_MODE },
          encoder: { format: "json" },
          include: [ACCESS_LOGGER],
        },
        [TLS_LOGGER]: {
          writer: {
            output: "file",
            filename: desired.tlsLog,
            mode: LOG_MODE,
            roll_size_mb: 1,
            roll_keep: 1,
          },
          encoder: { format: "json" },
          include: [TLS_LOGGER],
        },
      },
    },
    apps,
  };
  const json = canonical(config);
  return { json: Redacted.make(json), hash: Crypto.sha256Hex(json) };
};

/** Canonicalizes and hashes Caddy's `/config/` response (Caddy re-encodes JSON in arbitrary key order). */
export const hashOf = (running: string): string | undefined =>
  Option.getOrUndefined(
    Option.map(decodeJson(running), (parsed) => Crypto.sha256Hex(canonical(parsed))),
  );

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
