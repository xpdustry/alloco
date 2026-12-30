/** Renders the gateway's whole Caddy config. The same input gives the same bytes, or Caddy would reload. */
import { DomainRouting } from "@alloco/contract";
import * as Crypto from "@alloco/core/crypto/Crypto.ts";
import { SECRET_QUERY_PARAMS } from "@alloco/core/observability/Telemetry.ts";
import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";

import * as GatewayPorts from "./GatewayPorts.ts";

interface Upstream {
  readonly ip: string;
  readonly port: number;
  /** The unit that answers, named on the access log line. */
  readonly unit: string;
}

export interface PathRoute {
  readonly path: string;
  readonly upstream: Upstream;
  readonly stripPrefix: boolean;
}

export interface DomainRoute {
  readonly hostname: string;
  readonly upstream: Upstream;
  readonly redirect: DomainRouting.Redirect | null;
  readonly paths: ReadonlyArray<PathRoute>;
  /** Set to prove the name to the certificate authority through Cloudflare's DNS. */
  readonly dnsToken: Redacted.Redacted<string> | null;
  /** Refuses requests that did not come through Cloudflare. */
  readonly originLock: boolean;
}

export interface CrowdSec {
  readonly url: string;
  readonly key: Redacted.Redacted<string>;
  /** Off by default: a wrong ban locks the admin out. */
  readonly guardPanel: boolean;
  readonly appsecUrl: string | null;
}

export interface Desired {
  readonly adminSocket: string;
  readonly panel: {
    readonly hostname: string | null;
    readonly port: number;
    readonly proxyToken: Redacted.Redacted<string>;
    readonly dnsToken: Redacted.Redacted<string> | null;
    readonly originLock: boolean;
  };
  /** Cloudflare's networks; empty until they were fetched once. */
  readonly cloudflare: ReadonlyArray<string>;
  readonly domains: ReadonlyArray<DomainRoute>;
  readonly crowdsec?: CrowdSec | null | undefined;
  readonly accessLog: string;
  readonly tlsLog: string;
  readonly gatewayPorts?: GatewayPorts.GatewayPorts | undefined;
}

export interface Rendered {
  /** Holds DNS tokens and CrowdSec's key. */
  readonly json: Redacted.Redacted<string>;
  readonly hash: string;
}

/** The node and the gateway container both see the gateway's log directory at this path. */
export const LOG_DIR = "/srv/alloco/logs/gateway";
export const logFilesIn = (dir: string) => ({
  accessLog: `${dir}/access.log`,
  tlsLog: `${dir}/tls.log`,
});
export const { accessLog: ACCESS_LOG, tlsLog: TLS_LOG } = logFilesIn(LOG_DIR);
/** The access log field naming the unit a request went to; `AccessLog` reads it back. */
export const UNIT_FIELD = "alloco_unit";
export const PROXY_TOKEN_HEADER = "X-Alloco-Proxy";
export const CLIENT_IP_HEADER = "X-Alloco-Client-Ip";

const SERVER = "alloco";
const REDIRECT_SERVER = "alloco-redirect";
/** Caddy names per-server access loggers `http.log.access.<default_logger_name>`. */
const ACCESS_LOGGER = `http.log.access.${SERVER}`;
const CF_HEADER = "CF-Connecting-IP";
/** Caddy writes 0600 by default: a log shipper running as another user reads them. */
const LOG_MODE = "0644";
/** Where an access log line holds a URL: its query's credentials replaced, as the node's telemetry does. */
const URL_FIELDS = ["request>uri", "request>headers>Referer", "resp_headers>Location"];
const regexpEscaped = (text: string) => text.replaceAll(/[.*+?^${}()|[\]\\]/gu, "\\$&");
/** Only a secret parameter's value goes: the rest of the URL stays byte for byte, for a log reader. */
export const SECRET_VALUE = `(?i)([?&;](?:${Arr.join(Arr.map(SECRET_QUERY_PARAMS, regexpEscaped), "|")})=)[^&#]*`;
const accessEncoder: Json = {
  format: "filter",
  wrap: { format: "json" },
  fields: Record.fromEntries(
    Arr.map(URL_FIELDS, (field) => [
      field,
      { filter: "regexp", regexp: SECRET_VALUE, value: "${1}REDACTED" },
    ]),
  ),
};
/**
 * Caddy's JSON file writer takes whole days (`roll_keep_days`); `roll_keep_for` exists only in the
 * Caddyfile, and an unknown JSON field fails the whole config load. Unset, Caddy keeps ten 100 MiB
 * files for 90 days.
 */
const ACCESS_ROLL = { roll_size_mb: 25, roll_keep: 5, roll_keep_days: 7 };
const TLS_ROLL = { roll_size_mb: 1, roll_keep: 1 };
/** Grace period before Caddy closes open WebSockets after a config reload. */
const STREAM_CLOSE_DELAY = "24h";
/**
 * Caddy's own default is 16 KiB, which a few accounts' worth of cookies outgrow. Over HTTP/2 and
 * HTTP/3 one connection can hold this much for each of its open streams, so it stays far below
 * Go's 1 MiB.
 */
const MAX_HEADER_BYTES = 64 * 1024;

type Json = Readonly<Record<string, unknown>>;

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

const byKey = Order.mapInput(Order.String, ([key]: readonly [string, unknown]) => key);

const sortKeys = (_key: string, field: unknown): unknown =>
  Predicate.isReadonlyObject(field) && !Arr.isArray(field)
    ? Record.fromEntries(Arr.sort(Record.toEntries({ ...field }), byKey))
    : field;

export const canonical = (value: unknown): string =>
  // oxlint-disable-next-line effecttsgo/global-json -- plain acyclic data built here; stringify cannot throw on it.
  JSON.stringify(value, sortKeys);

/** Requests from outside Cloudflare; every request while its networks are unknown. */
const outside = (cloudflare: ReadonlyArray<string>): Json =>
  cloudflare.length === 0 ? {} : { not: [{ remote_ip: { ranges: cloudflare } }] };

/** Headers a client could send to pass for another address, or for our Caddy. */
const FORGEABLE = ["X-Real-IP", "Forwarded", PROXY_TOKEN_HEADER, CLIENT_IP_HEADER];

const proxyTo = (
  dial: string,
  set: Readonly<Record<string, ReadonlyArray<string>>> = {},
): Json => ({
  handler: "reverse_proxy",
  upstreams: [{ dial }],
  stream_close_delay: STREAM_CLOSE_DELAY,
  headers: {
    request: {
      delete: Arr.filter(FORGEABLE, (name) => !Object.hasOwn(set, name)),
      ...(Record.isEmptyReadonlyRecord(set) ? {} : { set }),
    },
  },
});

/** How long a ban takes to reach the gateway: the bouncer's own default is a minute. */
const CROWDSEC_EVERY = "10s";

/** AppSec gets this much of a body: the bouncer holds all it sends in memory. */
const APPSEC_BODY_BYTES = 1024 * 1024;

const crowdsecApp = ({ url, key, appsecUrl }: CrowdSec): Json => ({
  api_url: url,
  api_key: Redacted.value(key),
  ticker_interval: CROWDSEC_EVERY,
  ...(appsecUrl === null
    ? {}
    : {
        appsec_url: appsecUrl,
        appsec_max_body_bytes: APPSEC_BODY_BYTES,
        appsec_fail_open: true,
      }),
});

const tag = ({ unit }: Upstream): Json => ({ handler: "log_append", key: UNIT_FIELD, value: unit });

const BANS: Json = { handler: "crowdsec" };

/** The panel's domain never gets AppSec: config files saved there can look like attacks. */
const guardsOf = (crowdsec: CrowdSec | null): ReadonlyArray<Json> => {
  if (crowdsec === null) return [];
  return crowdsec.appsecUrl === null ? [BANS] : [BANS, { handler: "appsec" }];
};

/** What every request to a unit's domain passes first. A refused one still names its unit in the log. */
const entry = (upstream: Upstream, guards: ReadonlyArray<Json>): ReadonlyArray<Json> => [
  tag(upstream),
  ...guards,
];

const proxied = (upstream: Upstream, guards: ReadonlyArray<Json>): ReadonlyArray<Json> => [
  ...entry(upstream, guards),
  proxyTo(`${upstream.ip}:${upstream.port}`),
];

const locationOf = (redirect: DomainRouting.Redirect): string => {
  const to = DomainRouting.canonicalRedirect(redirect.to);
  return redirect.preservePath ? `${to.replace(/\/$/u, "")}{http.request.uri}` : to;
};

const pathRoute = (route: PathRoute, guards: ReadonlyArray<Json>): Json => {
  const prefix = DomainRouting.prefixOf(route.path);
  return {
    match: [{ path: [prefix, route.path] }],
    handle: [
      ...(route.stripPrefix ? [{ handler: "rewrite", strip_path_prefix: prefix }] : []),
      ...proxied(route.upstream, guards),
    ],
    terminal: true,
  };
};

const handlersOf = (
  { hostname, redirect, paths, upstream }: DomainRoute,
  guards: ReadonlyArray<Json>,
): ReadonlyArray<Json> => {
  // A redirect stored under older rules could hold a Caddy placeholder.
  if (redirect !== null && DomainRouting.redirectProblem(hostname, redirect) === undefined) {
    return [
      ...entry(upstream, guards),
      {
        handler: "static_response",
        status_code: redirect.status,
        headers: { Location: [locationOf(redirect)] },
      },
    ];
  }
  if (paths.length === 0) return proxied(upstream, guards);
  const routes = [
    ...Arr.map(DomainRouting.byPrecedence(paths), (route) => pathRoute(route, guards)),
    { handle: proxied(upstream, guards), terminal: true },
  ];
  return [{ handler: "subroute", routes }];
};

const refusal: Json = { handler: "static_response", status_code: 403, close: true };

/** The routes of one hostname, its origin lock first. */
const hostRoutes = (
  hostname: string,
  handle: ReadonlyArray<Json>,
  lock: { readonly cloudflare: ReadonlyArray<string>; readonly handle: ReadonlyArray<Json> } | null,
): ReadonlyArray<Json> => [
  ...(lock === null
    ? []
    : [
        {
          match: [{ host: [hostname], ...outside(lock.cloudflare) }],
          handle: lock.handle,
          terminal: true,
        },
      ]),
  { match: [{ host: [hostname] }], handle, terminal: true },
];

const dnsPolicy = (
  hostname: string | null,
  token: Redacted.Redacted<string> | null,
): ReadonlyArray<Json> => {
  if (hostname === null || token === null) return [];
  const provider = { name: "cloudflare", api_token: Redacted.value(token) };
  return [
    { subjects: [hostname], issuers: [{ module: "acme", challenges: { dns: { provider } } }] },
  ];
};

/** Caddy takes the first route that matches, so exact names go before wildcards. */
const routeOrder = Order.combine(
  Order.mapInput(Order.Boolean, ({ hostname }: DomainRoute) => Str.startsWith("*.")(hostname)),
  Order.mapInput(Order.String, ({ hostname }: DomainRoute) => hostname),
);

const servedDomains = ({ domains, panel }: Desired) =>
  Arr.sort(
    Arr.filter(domains, ({ hostname }) => hostname !== panel.hostname),
    routeOrder,
  );

export const servedHostnames = (desired: Desired): ReadonlyArray<string> => [
  ...(desired.panel.hostname === null ? [] : [desired.panel.hostname]),
  ...Arr.map(servedDomains(desired), ({ hostname }) => hostname),
];

/** Caddy's own redirect always goes to port 443: it takes `https_port` for an internal port. */
const redirectServer = (
  { httpPort, httpsPort }: GatewayPorts.GatewayPorts,
  hostnames: ReadonlyArray<string>,
): Json => ({
  listen: [`:${httpPort}`],
  routes: [
    {
      match: [{ host: hostnames }],
      handle: [
        {
          handler: "static_response",
          status_code: 308,
          headers: {
            Location: [`https://{http.request.host}:${httpsPort}{http.request.uri}`],
          },
          close: true,
        },
      ],
      terminal: true,
    },
  ],
});

const fileLogger = (filename: string, include: string, roll: Json, encoder: Json): Json => ({
  writer: { output: "file", filename, mode: LOG_MODE, ...roll },
  encoder,
  include: [include],
});

export const render = (desired: Desired): Rendered => {
  const { cloudflare, panel, crowdsec = null } = desired;
  const guards = guardsOf(crowdsec);
  const served = servedDomains(desired);
  const hostnames = servedHostnames(desired);
  const gatewayPorts = desired.gatewayPorts ?? GatewayPorts.DEFAULT;
  const { httpPort, httpsPort } = gatewayPorts;
  const redirects = httpsPort !== GatewayPorts.DEFAULT.httpsPort && hostnames.length > 0;
  const toPanel = proxyTo(`127.0.0.1:${panel.port}`, {
    [PROXY_TOKEN_HEADER]: [Redacted.value(panel.proxyToken)],
    [CLIENT_IP_HEADER]: ["{http.vars.client_ip}"],
  });
  const panelRoutes =
    panel.hostname === null
      ? []
      : hostRoutes(
          panel.hostname,
          [...(crowdsec?.guardPanel === true ? [BANS] : []), toPanel],
          panel.originLock ? { cloudflare, handle: [refusal] } : null,
        );
  const tenantRoutes = Arr.flatMap(served, (domain) =>
    hostRoutes(
      domain.hostname,
      handlersOf(domain, guards),
      domain.originLock ? { cloudflare, handle: [tag(domain.upstream), refusal] } : null,
    ),
  );
  const forged = {
    ...(cloudflare.length === 0 ? {} : { match: [outside(cloudflare)] }),
    handle: [{ handler: "headers", request: { delete: [CF_HEADER] } }],
  };
  const policies = [
    ...dnsPolicy(panel.hostname, panel.dnsToken),
    ...Arr.flatMap(served, (domain) => dnsPolicy(domain.hostname, domain.dnsToken)),
  ];
  const json = canonical({
    admin: { listen: `unix/${desired.adminSocket}` },
    logging: {
      logs: {
        default: { exclude: [ACCESS_LOGGER] },
        [SERVER]: fileLogger(desired.accessLog, ACCESS_LOGGER, ACCESS_ROLL, accessEncoder),
        tls: fileLogger(desired.tlsLog, "tls", TLS_ROLL, { format: "json" }),
      },
    },
    apps: {
      http: {
        ...(httpPort === GatewayPorts.DEFAULT.httpPort ? {} : { http_port: httpPort }),
        ...(httpsPort === GatewayPorts.DEFAULT.httpsPort ? {} : { https_port: httpsPort }),
        servers: {
          [SERVER]: {
            listen: [`:${httpsPort}`],
            ...(redirects ? { automatic_https: { disable_redirects: true } } : {}),
            max_header_bytes: MAX_HEADER_BYTES,
            routes: [forged, ...panelRoutes, ...tenantRoutes],
            logs: { default_logger_name: SERVER },
            ...(cloudflare.length === 0
              ? {}
              : {
                  trusted_proxies: { source: "static", ranges: cloudflare },
                  client_ip_headers: [CF_HEADER],
                }),
          },
          ...(redirects ? { [REDIRECT_SERVER]: redirectServer(gatewayPorts, hostnames) } : {}),
        },
      },
      ...(crowdsec === null ? {} : { crowdsec: crowdsecApp(crowdsec) }),
      ...(policies.length === 0 ? {} : { tls: { automation: { policies } } }),
    },
  });
  return { json: Redacted.make(json), hash: Crypto.sha256Hex(json) };
};

/** Caddy answers a config with its keys in another order; `undefined` when it is not JSON. */
export const hashOf = (running: string): string | undefined =>
  Option.getOrUndefined(
    Option.map(decodeJson(running), (parsed) => Crypto.sha256Hex(canonical(parsed))),
  );
