/** Pure Caddy JSON config renderer; deterministic output prevents spurious reloads. */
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

import * as Identity from "./DomainIdentity.ts";
import * as GatewayPorts from "./GatewayPorts.ts";

export type AcmeState = "waiting_for_dns" | "active";

/** Static bridge IP from SQLite, never a container name or engine-assigned IP. */
export interface Upstream {
  readonly ip: string;
  readonly port: number;
  /** The unit serving it: each access log line it answers names it as `UNIT_FIELD`. */
  readonly unit?: string | undefined;
}

export interface Redirect {
  /** Rendered only when `DomainRouting.redirectProblem` takes it: no Caddy placeholder can hide in it. */
  readonly to: string;
  readonly status: 301 | 302 | 307 | 308;
  readonly preservePath: boolean;
}

export interface PathRoute {
  /** A prefix such as `/api/*`, validated by `DomainRouting.pathProblem`. */
  readonly path: string;
  readonly upstream: Upstream;
  readonly stripPrefix: boolean;
}

export interface DomainRoute {
  readonly hostname: string;
  /** Where requests no path route takes go; unused while `redirect` is set. */
  readonly upstream: Upstream;
  readonly redirect?: Redirect | null | undefined;
  readonly paths?: ReadonlyArray<PathRoute> | undefined;
  readonly acmeState: AcmeState;
  /** Cloudflare `Zone:DNS:Edit` token for DNS-01 challenges, decrypted immediately before rendering. */
  readonly dnsToken: Redacted.Redacted<string> | null;
  /** Rejects non-Cloudflare client IPs with 403. */
  readonly originLock: boolean;
}

/** What the operator adds to every pushed config, from `OVERLAY_FILE` in alloco's data directory. */
export interface Overlay {
  /** Merged under the rendered `apps`: alloco's own values win, and reserved paths are refused. */
  readonly apps?: Json;
  /** Placed before the proxy or redirect of every tenant route, never on the panel's. */
  readonly handlers?: ReadonlyArray<Json>;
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
    /** Cloudflare token issuing the panel's certificate over DNS-01, as for a domain. */
    readonly dnsToken?: Redacted.Redacted<string> | null | undefined;
    readonly originLock?: boolean | undefined;
  };
  /** Cloudflare edge CIDRs (IPv4 and IPv6); empty if never fetched. */
  readonly cloudflare: ReadonlyArray<string>;
  readonly domains: ReadonlyArray<DomainRoute>;
  readonly accessLog: string;
  readonly tlsLog: string;
  readonly overlay?: Overlay | undefined;
  readonly gatewayPorts?: GatewayPorts.GatewayPorts | undefined;
}

export interface Rendered {
  /** Canonical JSON; kept redacted because it embeds DNS-01 tokens. */
  readonly json: Redacted.Redacted<string>;
  /** SHA-256 hex digest of `json`. */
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
const TLS_LOGGER = "tls";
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

export const OVERLAY_FILE = "gateway-overlay.json";
export const MAX_OVERLAY_BYTES = 64 * 1024;

/** Paths an overlay may not reach: routes, listeners and certificates stay alloco's. */
const RESERVED: ReadonlyArray<ReadonlyArray<string>> = [
  ["http", "servers"],
  ["http", "http_port"],
  ["http", "https_port"],
  ["tls", "automation"],
  ["tls", "certificates"],
];
/** Caddy decodes these apps' fields case-insensitively, with Unicode folding: only exact keys are checkable. */
const RENDERED_APPS = ["http", "tls"];
const PLAIN_KEY = /^[a-z0-9_]+$/u;
const SHORTEST_SECRET = 12;

const isObject = (value: unknown): value is Json =>
  Predicate.isReadonlyObject(value) && !Arr.isArray(value);

const byKey = Order.mapInput(Order.String, ([key]: readonly [string, unknown]) => key);

const sortKeys = (_key: string, field: unknown): unknown =>
  isObject(field) ? Record.fromEntries(Arr.sort(Record.toEntries(field), byKey)) : field;

export const canonical = (value: unknown): string =>
  // oxlint-disable-next-line effecttsgo/global-json -- plain acyclic data built here; stringify cannot throw on it.
  JSON.stringify(value, sortKeys);

/** `extra` merged under `base`: objects merge at every depth, and `base` wins every conflict. */
const mergeUnder = (base: Json, extra: Json): Json =>
  Record.fromEntries([
    ...Arr.filter(Record.toEntries(extra), ([key]) => !Object.hasOwn(base, key)),
    ...Arr.map(Record.toEntries(base), ([key, value]): readonly [string, unknown] => {
      const other = extra[key];
      return [key, isObject(value) && isObject(other) ? mergeUnder(value, other) : value];
    }),
  ]);

const reaches = (apps: Json, path: ReadonlyArray<string>): boolean => {
  const [head, ...rest] = path;
  if (head === undefined) return true;
  const next = apps[head];
  return next !== undefined && (rest.length === 0 || (isObject(next) && reaches(next, rest)));
};

const keysIn = (value: unknown): ReadonlyArray<string> => {
  if (Arr.isArray(value)) return Arr.flatMap(value, keysIn);
  return isObject(value)
    ? Arr.flatMap(Record.toEntries(value), ([key, field]) => [key, ...keysIn(field)])
    : [];
};

/** The overlay as parsed JSON, or why it is refused before Caddy ever sees it. */
export const checkOverlay = (input: unknown): Overlay | string => {
  if (!isObject(input)) return "it must be a JSON object";
  const unknown = Arr.filter(Record.keys(input), (key) => key !== "apps" && key !== "handlers");
  if (unknown.length > 0) {
    return `it may hold only "apps" and "handlers", not ${Arr.join(unknown, ", ")}`;
  }
  const { apps, handlers } = input;
  if (apps !== undefined) {
    if (!isObject(apps) || !Arr.every(Record.values(apps), isObject)) {
      return '"apps" must map app names to JSON objects';
    }
    const [aliased] = Arr.flatMap(RENDERED_APPS, (app) => {
      const fields = apps[app];
      return isObject(fields)
        ? Arr.map(
            Arr.filter(Record.keys(fields), (key) => !PLAIN_KEY.test(key)),
            (key) => `${app}.${key}`,
          )
        : [];
    });
    if (aliased !== undefined) {
      return `"apps.${aliased}" must be spelled in plain lowercase: Caddy would read it as another field`;
    }
    const reserved = Arr.findFirst(RESERVED, (path) => reaches(apps, path));
    if (Option.isSome(reserved)) {
      return `"apps.${Arr.join(reserved.value, ".")}" belongs to alloco: routes, listeners and certificates cannot be overlaid`;
    }
  }
  if (keysIn(handlers).includes("@id")) {
    return '"handlers" cannot have an "@id": every domain\'s route gets a copy, and Caddy refuses a repeated one';
  }
  if (
    handlers !== undefined &&
    (!Arr.isArray(handlers) ||
      !Arr.every(
        handlers,
        (handler) => isObject(handler) && typeof handler["handler"] === "string",
      ))
  ) {
    return '"handlers" must be a list of Caddy handler objects, each naming its "handler"';
  }
  return {
    ...(isObject(apps) ? { apps } : {}),
    ...(Arr.isArray(handlers) ? { handlers: Arr.filter(handlers, isObject) } : {}),
  };
};

/** `OVERLAY_FILE`'s bytes as an overlay, or why not; never echoes them, which may hold an API key. */
export const parseOverlay = (bytes: Uint8Array): Overlay | string => {
  if (bytes.length > MAX_OVERLAY_BYTES) return "it is larger than 64 KiB";
  return Option.match(decodeJson(new TextDecoder().decode(bytes)), {
    onNone: () => "it is not valid JSON",
    onSome: checkOverlay,
  });
};

const stringsIn = (value: unknown): ReadonlyArray<string> => {
  if (typeof value === "string") return [value];
  if (Arr.isArray(value)) return Arr.flatMap(value, stringsIn);
  return isObject(value) ? Arr.flatMap(Record.values(value), stringsIn) : [];
};

/** The overlay's string values long enough to be a key or a password: cut from what Caddy says of it. */
export const secretsOf = (overlay: Overlay): ReadonlyArray<string> =>
  Arr.filter(
    stringsIn([overlay.apps ?? {}, overlay.handlers ?? []]),
    (value) => value.length >= SHORTEST_SECRET,
  );

/** What an applied overlay adds, for Node › Health. */
export const describeOverlay = (overlay: Overlay) => {
  const handlers = overlay.handlers?.length ?? 0;
  const apps = Record.keys(overlay.apps ?? {});
  return [
    `${handlers} ${handlers === 1 ? "handler" : "handlers"} before every tenant route's proxy`,
    ...(apps.length === 0 ? [] : [`apps merged: ${Arr.join(apps, ", ")}`]),
  ].join("; ");
};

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

/** Fails closed (403) when Cloudflare CIDRs are empty so origin-locked hosts never open up. */
const originLock = (
  hostname: string,
  cloudflare: ReadonlyArray<string>,
  upstream: Upstream = { ip: "", port: 0 },
): Json => ({
  match: [
    {
      host: [hostname],
      ...(cloudflare.length === 0 ? {} : { not: [{ remote_ip: { ranges: cloudflare } }] }),
    },
  ],
  handle: taggedFor(upstream, { handler: "static_response", status_code: 403, close: true }),
  terminal: true,
});

const dialOf = (upstream: Upstream) => `${upstream.ip}:${upstream.port}`;

/** Names the unit on the request's access log line, ahead of the handler answering for it. */
const taggedFor = (upstream: Upstream, handler: Json): ReadonlyArray<Json> =>
  upstream.unit === undefined
    ? [handler]
    : [{ handler: "log_append", key: UNIT_FIELD, value: upstream.unit }, handler];

/** The request's path and query appended to `to` when kept, its trailing `/` dropped. */
const locationOf = (redirect: Redirect): string => {
  const to = DomainRouting.canonicalRedirect(redirect.to);
  return redirect.preservePath ? `${to.replace(/\/$/u, "")}{http.request.uri}` : to;
};

const redirectTo = (redirect: Redirect): Json => ({
  handler: "static_response",
  status_code: redirect.status,
  headers: { Location: [locationOf(redirect)] },
});

/** `/api/*` also matches `/api` itself; Caddy's path matcher ignores case. */
const pathRoute = (route: PathRoute): Json => {
  const prefix = route.path.slice(0, -2);
  return {
    match: [{ path: [prefix, route.path] }],
    handle: [
      ...(route.stripPrefix ? [{ handler: "rewrite", strip_path_prefix: prefix }] : []),
      ...taggedFor(route.upstream, proxyTo(dialOf(route.upstream))),
    ],
    terminal: true,
  };
};

const handlersOf = (domain: DomainRoute): ReadonlyArray<Json> => {
  const { redirect, upstream } = domain;
  // One stored under older rules may hold a Caddy placeholder: the domain serves its port instead.
  if (
    redirect !== undefined &&
    redirect !== null &&
    DomainRouting.redirectProblem(domain.hostname, redirect) === undefined
  ) {
    return taggedFor(upstream, redirectTo(redirect));
  }
  const paths = domain.paths ?? [];
  if (paths.length === 0) return taggedFor(upstream, proxyTo(dialOf(upstream)));
  return [
    {
      handler: "subroute",
      routes: [
        // Caddy runs the first route that matches: the longest prefix goes first.
        ...Arr.map(DomainRouting.byPrecedence(paths), pathRoute),
        { handle: taggedFor(upstream, proxyTo(dialOf(upstream))), terminal: true },
      ],
    },
  ];
};

const tenantRoutes = (desired: Desired, domain: DomainRoute): ReadonlyArray<Json> => {
  const route: Json = {
    match: [{ host: [domain.hostname] }],
    handle: [...(desired.overlay?.handlers ?? []), ...handlersOf(domain)],
    terminal: true,
  };
  return domain.originLock
    ? [originLock(domain.hostname, desired.cloudflare, domain.upstream), route]
    : [route];
};

const dnsPolicy = (hostname: string, token: Redacted.Redacted<string>): Json => ({
  subjects: [hostname],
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

export const render = (desired: Desired): Rendered => {
  const served = servedDomains(desired);
  const { cloudflare, panel } = desired;
  const gatewayPorts = desired.gatewayPorts ?? GatewayPorts.DEFAULT;
  const { httpPort, httpsPort } = gatewayPorts;
  const hostnames = servedHostnames(desired);
  const redirects = httpsPort !== GatewayPorts.DEFAULT.httpsPort && hostnames.length > 0;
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
          ...(panel.originLock === true ? [originLock(panel.hostname, cloudflare)] : []),
          {
            match: [{ host: [panel.hostname] }],
            handle: [proxyTo(`127.0.0.1:${panel.port}`, panelHeaders)],
            terminal: true,
          },
        ];
  const policies = [
    ...(panel.hostname === null || panel.dnsToken === null || panel.dnsToken === undefined
      ? []
      : [dnsPolicy(panel.hostname, panel.dnsToken)]),
    ...Arr.flatMap(served, (domain) =>
      domain.dnsToken === null ? [] : [dnsPolicy(domain.hostname, domain.dnsToken)],
    ),
  ];
  const apps: Json = {
    http: {
      ...(httpPort === GatewayPorts.DEFAULT.httpPort ? {} : { http_port: httpPort }),
      ...(httpsPort === GatewayPorts.DEFAULT.httpsPort ? {} : { https_port: httpsPort }),
      servers: {
        [SERVER]: {
          listen: [`:${httpsPort}`],
          ...(redirects ? { automatic_https: { disable_redirects: true } } : {}),
          max_header_bytes: MAX_HEADER_BYTES,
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
        ...(redirects ? { [REDIRECT_SERVER]: redirectServer(gatewayPorts, hostnames) } : {}),
      },
    },
    ...(policies.length === 0 ? {} : { tls: { automation: { policies } } }),
  };
  const config = {
    admin: {
      listen: `unix/${desired.adminSocket}`,
      "@id": Identity.marker(desired.installation),
      // Caddy autosaves only the bare config: a module of the overlay failing at the next start
      // can never keep `caddy run --resume` down.
      ...(desired.overlay === undefined ? {} : { config: { persist: false } }),
    },
    logging: {
      logs: {
        default: { exclude: [ACCESS_LOGGER] },
        [SERVER]: {
          writer: {
            output: "file",
            filename: desired.accessLog,
            mode: LOG_MODE,
            ...ACCESS_ROLL,
          },
          encoder: accessEncoder,
          include: [ACCESS_LOGGER],
        },
        [TLS_LOGGER]: {
          writer: {
            output: "file",
            filename: desired.tlsLog,
            mode: LOG_MODE,
            ...TLS_ROLL,
          },
          encoder: { format: "json" },
          include: [TLS_LOGGER],
        },
      },
    },
    apps: desired.overlay?.apps === undefined ? apps : mergeUnder(apps, desired.overlay.apps),
  };
  const json = canonical(config);
  return { json: Redacted.make(json), hash: Crypto.sha256Hex(json) };
};

/** Canonicalizes and hashes Caddy's `/config/` response (Caddy re-encodes JSON in arbitrary key order). */
export const hashOf = (running: string): string | undefined =>
  Option.getOrUndefined(
    Option.map(decodeJson(running), (parsed) => Crypto.sha256Hex(canonical(parsed))),
  );

/** The file writers of `logging.logs` in a config as Caddy holds it, by log name. */
const fileLogsOf = (
  config: unknown,
): ReadonlyArray<{ readonly name: string; readonly writer: Json }> => {
  const logs =
    isObject(config) && isObject(config["logging"]) ? config["logging"]["logs"] : undefined;
  return Arr.flatMap(isObject(logs) ? Record.toEntries(logs) : [], ([name, log]) => {
    const writer = isObject(log) ? log["writer"] : undefined;
    return isObject(writer) && writer["output"] === "file" && typeof writer["filename"] === "string"
      ? [{ name, writer }]
      : [];
  });
};

/** The log files a config opens, each with the policy it asks for: its writer, canonically. */
export const logFilesOf = (
  config: string,
): ReadonlyArray<readonly [file: string, policy: string]> =>
  Option.match(decodeJson(config), {
    onNone: () => [],
    onSome: (parsed) =>
      Arr.map(fileLogsOf(parsed), ({ writer }) => [String(writer["filename"]), canonical(writer)]),
  });

/**
 * The log files `running` holds open under a policy other than `desired`'s. Caddy pools file
 * writers by filename and reuses an open one across a config reload, with the policy it was
 * opened with: only a reload that leaves the file out lets the next one reopen it.
 */
export const staleLogFiles = (running: string, desired: string): ReadonlyArray<string> => {
  const held = new Map(logFilesOf(running));
  return Arr.map(
    Arr.filter(logFilesOf(desired), ([file, policy]) => {
      const was = held.get(file);
      return was !== undefined && was !== policy;
    }),
    ([file]) => file,
  );
};

/**
 * `config` without the logs that write to `files`: Caddy then closes those files when it loads
 * it. Caddy does not save it for a restart to resume.
 */
export const withoutLogFiles = (config: string, files: ReadonlyArray<string>): string =>
  Option.match(decodeJson(config), {
    onNone: () => config,
    onSome: (parsed) => {
      if (
        !isObject(parsed) ||
        !isObject(parsed["logging"]) ||
        !isObject(parsed["logging"]["logs"])
      ) {
        return config;
      }
      const released = new Set(
        Arr.map(
          Arr.filter(fileLogsOf(parsed), ({ writer }) =>
            files.includes(String(writer["filename"])),
          ),
          ({ name }) => name,
        ),
      );
      const admin = isObject(parsed["admin"]) ? parsed["admin"] : {};
      const adminConfig = isObject(admin["config"]) ? admin["config"] : {};
      return canonical({
        ...parsed,
        // Caddy autosaves what it loads, unless told not to: this is a step, not a config to resume.
        admin: { ...admin, config: { ...adminConfig, persist: false } },
        logging: {
          ...parsed["logging"],
          logs: Record.filter(parsed["logging"]["logs"], (_, name) => !released.has(name)),
        },
      });
    },
  });

/**
 * `config` with the proxy token the panel route sets replaced by `token`, so a config rendered by
 * an earlier boot proves its requests to this one. Only that header is touched: an overlay's own
 * handlers and response headers may share its name.
 */
export const withProxyToken = (config: string, token: Redacted.Redacted<string>): string => {
  const swapPanel = (route: unknown): unknown => {
    // The panel route is the only one whose sole handler is alloco's reverse proxy setting the token.
    if (!isObject(route) || !Arr.isArray(route["handle"]) || route["handle"].length !== 1) {
      return route;
    }
    const [proxy] = route["handle"];
    if (!isObject(proxy) || proxy["handler"] !== "reverse_proxy") return route;
    const headers = isObject(proxy["headers"]) ? proxy["headers"] : {};
    const request = isObject(headers["request"]) ? headers["request"] : {};
    const set = isObject(request["set"]) ? request["set"] : {};
    if (!Arr.isArray(set[PROXY_TOKEN_HEADER])) return route;
    return {
      ...route,
      handle: [
        {
          ...proxy,
          headers: {
            ...headers,
            request: { ...request, set: { ...set, [PROXY_TOKEN_HEADER]: [Redacted.value(token)] } },
          },
        },
      ],
    };
  };
  return Option.match(decodeJson(config), {
    onNone: () => config,
    onSome: (parsed) => {
      if (!isObject(parsed) || !isObject(parsed["apps"])) return config;
      const http = parsed["apps"]["http"];
      if (!isObject(http) || !isObject(http["servers"])) return config;
      const server = http["servers"][SERVER];
      if (!isObject(server) || !Arr.isArray(server["routes"])) return config;
      return canonical({
        ...parsed,
        apps: {
          ...parsed["apps"],
          http: {
            ...http,
            servers: {
              ...http["servers"],
              [SERVER]: { ...server, routes: Arr.map(server["routes"], swapPanel) },
            },
          },
        },
      });
    },
  });
};
