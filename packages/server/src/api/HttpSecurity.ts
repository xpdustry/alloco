import { Ids, SESSION_COOKIE } from "@alloco/contract";
import { Logger, type Level as LogLevel } from "@alloco/core/observability/Logger.ts";
import * as Metrics from "@alloco/core/observability/Metrics.ts";
import * as Arr from "effect/Array";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import {
  HttpBody,
  HttpEffect,
  HttpRouter,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import type * as Types from "effect/Types";

import { Domains } from "#domains/DomainService.ts";
import * as Initiated from "#ops/InitiatedOperations.ts";
import { isDiskFailure, StoreError } from "#store/StoreErrors.ts";
import { DISK_FAILED, SelfUpdate, type Settling, UNREADABLE_RECORD } from "#system/SelfUpdate.ts";

import { CONSOLE_PATH, FORWARD_PATH, MCP_PATH, routeOf } from "./RouteNames.ts";

export interface Options {
  readonly port: number;
  readonly origins: ReadonlyArray<URL>;
}

const LOOPBACK_HOSTS = ["127.0.0.1", "localhost", "[::1]"] as const;
const MUTATING = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const NO_STORE = { "cache-control": "no-store" };
const PROBLEM_BASE = "https://alloco.dev/problems";
const PROBLEM_CONTENT_TYPE = "application/problem+json";

const PROBLEM_BY_STATUS: Readonly<
  Record<number, { readonly slug: string; readonly title: string }>
> = {
  400: { slug: "bad-request", title: "Bad request" },
  401: { slug: "unauthenticated", title: "Sign in or use a valid token" },
  403: { slug: "forbidden", title: "Permission denied" },
  404: { slug: "not-found", title: "Route not found" },
  405: { slug: "method-not-allowed", title: "Method not allowed" },
  413: { slug: "payload-too-large", title: "Request body too large" },
  415: { slug: "unsupported-media-type", title: "Unsupported media type" },
  416: { slug: "range-not-satisfiable", title: "Range not satisfiable" },
  421: { slug: "misdirected-request", title: "Unknown Host header" },
};

const problemPayload = (status: number, slug: string, title: string, detail?: string) =>
  detail === undefined || detail === ""
    ? { type: `${PROBLEM_BASE}/${slug}`, title, status }
    : { type: `${PROBLEM_BASE}/${slug}`, title, status, detail };

export const problemResponse = (status: number, slug: string, title: string, detail?: string) =>
  HttpServerResponse.jsonUnsafe(problemPayload(status, slug, title, detail), {
    status,
    contentType: PROBLEM_CONTENT_TYPE,
    headers: NO_STORE,
  });

const isProblem = (response: HttpServerResponse.HttpServerResponse) =>
  Str.startsWith(PROBLEM_CONTENT_TYPE)(Str.toLowerCase(response.headers["content-type"] ?? ""));

const textDetail = (response: HttpServerResponse.HttpServerResponse): string | undefined => {
  if (response.status >= 500 || response.body._tag !== "Uint8Array") return undefined;
  const contentType = Str.toLowerCase(response.headers["content-type"] ?? "");
  if (contentType !== "" && !Str.startsWith("text/plain")(contentType)) return undefined;
  const text = Str.trim(new TextDecoder().decode(response.body.body));
  return text === "" ? undefined : text;
};

/** Ensures every 4xx/5xx answer carries an RFC 9457 body without exposing 5xx internals. */
export const normalizeProblem = (
  response: HttpServerResponse.HttpServerResponse,
): HttpServerResponse.HttpServerResponse => {
  if (response.status < 400 || isProblem(response)) return response;
  const descriptor =
    response.status >= 500
      ? { slug: "internal-error", title: "Internal server error" }
      : (PROBLEM_BY_STATUS[response.status] ?? { slug: "request-error", title: "Request failed" });
  const body = HttpBody.jsonUnsafe(
    problemPayload(response.status, descriptor.slug, descriptor.title, textDetail(response)),
    PROBLEM_CONTENT_TYPE,
  );
  return HttpServerResponse.setBody(response, body);
};

export const REQUEST_ID_HEADER = "x-request-id";

const decodeProblemBody = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);

/**
 * `link`, a path on the panel, under the panel's public origin once the node has one: the gateway
 * serves the panel there over HTTPS. Relative until then, for the client to resolve.
 */
export const publicLink = (panelHostname: string | null, link: string) =>
  panelHostname === null || !Str.startsWith("/")(link) ? link : `https://${panelHostname}${link}`;

/**
 * Stamps RFC 9457 `instance` with `urn:alloco:request:<requestId>` matching `x-request-id` and log
 * annotations, and makes a 403's `extendUrl` absolute through `publicLink`.
 */
const finishProblem = (
  response: HttpServerResponse.HttpServerResponse,
  requestId: string,
  panelHostname: Effect.Effect<string | null>,
) =>
  !isProblem(response) || response.body._tag !== "Uint8Array"
    ? Effect.succeed(response)
    : decodeProblemBody(new TextDecoder().decode(response.body.body)).pipe(
        Effect.flatMap((problem) => {
          const extendUrl = problem["extendUrl"];
          return typeof extendUrl === "string"
            ? Effect.map(panelHostname, (panel) => ({
                ...problem,
                extendUrl: publicLink(panel, extendUrl),
              }))
            : Effect.succeed(problem);
        }),
        Effect.match({
          onFailure: () => response,
          onSuccess: (problem) =>
            HttpServerResponse.setBody(
              response,
              HttpBody.jsonUnsafe(
                { ...problem, instance: `urn:alloco:request:${requestId}` },
                PROBLEM_CONTENT_TYPE,
              ),
            ),
        }),
      );

const allowedOrigins = (options: Options): ReadonlySet<string> =>
  new Set([
    ...Arr.map(LOOPBACK_HOSTS, (host) => `http://${host}:${options.port}`),
    ...Arr.map(options.origins, (url) => url.origin),
  ]);

const isLoopbackHost = (hostname: string) =>
  hostname === "localhost" || hostname === "[::1]" || /^127(?:\.\d{1,3}){3}$/u.test(hostname);

/**
 * Determines whether configured origins require `Secure` session cookies.
 * Decided from configuration rather than the request `Host` header (which a proxy can rewrite);
 * plain HTTP on loopback cannot carry `Secure` cookies. A persisted panel hostname also enables
 * `Secure` cookies (`Auth.ts`).
 */
export const secureCookies = (options: Options) =>
  !Arr.every(options.origins, (url) => isLoopbackHost(url.hostname));

/**
 * The one policy a route may send in place of the panel's: a volume file shown inline
 * (`/files/media`). Served from the panel's origin, a file opened on its own must not act as a page
 * of it: an SVG is a document that may carry script. `sandbox` gives it an opaque origin with
 * scripts off; the rest lets it draw its own styles and embedded images, and nothing else. Not
 * combined with the panel's, whose `style-src 'self'` would block the SVG's own `<style>`.
 */
export const MEDIA_POLICY =
  "sandbox; default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'none'";

const securityHeaders = (origins: ReadonlySet<string>): Readonly<Record<string, string>> => {
  // CSP grammar forbids IPv6 literal hosts; 'self' already covers the page's own WebSocket origin.
  const sockets = Arr.map(
    Arr.filter(
      Arr.fromIterable(origins),
      (origin) => !Str.startsWith("[")(new URL(origin).hostname),
    ),
    (origin) => ` ws${Str.slice(4)(origin)}`,
  );
  const policy = [
    "default-src 'none'",
    "script-src 'self'",
    "style-src 'self'",
    "style-src-attr 'unsafe-inline'",
    "img-src 'self' data:",
    "media-src 'self'",
    "font-src 'self'",
    `connect-src 'self'${Arr.join(sockets, "")}`,
    "manifest-src 'self'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ];
  return {
    "content-security-policy": Arr.join(policy, "; "),
    "x-frame-options": "DENY",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
  };
};

const refuse = (status: 403 | 421, reason: string) =>
  status === 421
    ? problemResponse(421, "misdirected-request", "Unknown Host header", reason)
    : problemResponse(403, "forbidden-origin", "Origin not allowed.", reason);

export const bearerOf = (authorization: string | undefined) =>
  authorization !== undefined && Str.toLowerCase(Str.slice(0, 7)(authorization)) === "bearer "
    ? Str.trim(Str.slice(7)(authorization))
    : undefined;

/** Strips query parameters so tokens, invite codes, and cursors never appear in request logs. */
const pathOf = (url: string) => Str.split(url, "?")[0];

/**
 * Enforces CSRF origin checks for cookie-authenticated mutations and WebSocket upgrades.
 * Any request that sends an `Origin` header must match an allowed origin; cookie-borne mutations
 * and WebSocket upgrades require an `Origin` header because browsers attach cookies cross-site
 * and WebSockets are not gated by CORS.
 */
const originRefusal = (
  request: HttpServerRequest.HttpServerRequest,
  origins: ReadonlySet<string>,
  panelOrigin: string | undefined,
): string | undefined => {
  const origin = request.headers["origin"];
  if (origin !== undefined) {
    return origins.has(origin) || origin === panelOrigin ? undefined : "origin not allowed";
  }
  // `/v1/mcp` takes no cookie, so a request without a bearer is refused there as unauthenticated.
  const cookieBorne =
    bearerOf(request.headers["authorization"]) === undefined && pathOf(request.url) !== MCP_PATH;
  const changes = MUTATING.has(request.method) || request.headers["upgrade"] !== undefined;
  return changes && cookieBorne ? "origin required" : undefined;
};

/**
 * Returns true when a request carries any `Authorization` header so authentication ignores any
 * session cookie that accompanied it, across both `HttpApi` routes and streaming endpoints.
 */
export const judgedByAuthorization = (request: HttpServerRequest.HttpServerRequest) =>
  request.headers["authorization"] !== undefined;

export const credentialOf = (
  request: HttpServerRequest.HttpServerRequest,
):
  | { readonly kind: "bearer" | "cookie"; readonly secret: Redacted.Redacted<string> }
  | undefined => {
  const bearer = bearerOf(request.headers["authorization"]);
  if (bearer !== undefined && bearer !== "") {
    return { kind: "bearer", secret: Redacted.make(bearer) };
  }
  const cookie = request.cookies[SESSION_COOKIE];
  return cookie === undefined || cookie === "" || judgedByAuthorization(request)
    ? undefined
    : { kind: "cookie", secret: Redacted.make(cookie) };
};

const isStoreError = Schema.is(StoreError);

/** Seconds a refused change waits before it is tried again: a settling node answers within a minute. */
const SETTLING_RETRY_SECONDS = 5;

/**
 * POSTs that only read, with a body too large or too structured for a query string: the panel asks
 * `/v1/checks` on every screen, so refusing it while an update settles greys out every button.
 */
const QUERIES = new Set(["/v1/checks", "/v1/recipe-checks"]);

/**
 * Changes taken while a restart or update settles: signing in, which a rollback at worst asks
 * again, starting an update or restart, which refuses with `update_in_progress` itself, and the
 * `QUERIES`, which change nothing. Signing out is not one: a rollback would bring back the
 * sessions and tokens it revoked.
 */
const settlesAnyway = (path: string) =>
  path === "/v1/auth/login" ||
  path === "/v1/system/update" ||
  path === "/v1/system/restart" ||
  QUERIES.has(path);

/** WebSockets that change something: a console takes commands, and a forward files its session. */
const WRITING_STREAMS = new Set([CONSOLE_PATH, FORWARD_PATH]);

/** Whether `request` would change what a rollback undoes, so waits while an update settles. */
const changes = (request: HttpServerRequest.HttpServerRequest) => {
  const path = pathOf(request.url);
  return MUTATING.has(request.method)
    ? !settlesAnyway(path)
    : WRITING_STREAMS.has(routeOf(request.method, path));
};

const settlingDetail = (kind: Exclude<Settling, "disk">) => {
  switch (kind) {
    case "unreadable":
      return `alloco cannot tell whether an update or restart is still settling. ${UNREADABLE_RECORD}`;
    case "restart":
    case "update":
      return `alloco is finishing ${kind === "restart" ? "a restart" : "an update"}; try again in a moment. If it does not finish, run \`alloco update resume\` on the host. After a disk error, check the disk and reboot the host first.`;
  }
};

const unavailable = (service: "node" | "disk", detail: string) =>
  HttpServerResponse.jsonUnsafe(
    {
      type: `${PROBLEM_BASE}/unavailable`,
      title: "Service unavailable",
      status: 503,
      service,
      detail,
    },
    {
      status: 503,
      contentType: PROBLEM_CONTENT_TYPE,
      headers: {
        ...NO_STORE,
        ...(service === "node" ? { "retry-after": String(SETTLING_RETRY_SECONDS) } : {}),
      },
    },
  );

/** Trying again does not help here: a person has to. */
const diskFailed = unavailable("disk", DISK_FAILED);

/**
 * Refuses a change while a restart or update has not settled: if it rolls back, the store goes
 * back to its copy from before, and the change, and the record of any operation it began, with it.
 */
const settlingResponse = (kind: Settling) =>
  kind === "disk" ? diskFailed : unavailable("node", settlingDetail(kind));

const isDiskDefect = (reason: Cause.Reason<unknown>) =>
  Cause.isDieReason(reason) && isStoreError(reason.defect) && isDiskFailure(reason.defect);

/**
 * Logs why a request died, and answers what the operator can do when the disk failed. Anyone can
 * ask while the disk is down, so that is one line each, without the stack.
 */
const answerDefects =
  (logger: Logger["Service"]) =>
  <E, R>(answered: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>) =>
    Effect.catchCauseIf(answered, Cause.hasDies, (cause) => {
      const isDisk = cause.reasons.some(isDiskDefect);
      const [reason = "", ...stack] = Cause.pretty(cause).split("\n");
      return Effect.andThen(
        logger.emit(
          "http.failed",
          { cause: [reason, ...(isDisk ? [] : stack)].join("\n") },
          "error",
        ),
        isDisk ? Effect.succeed(diskFailed) : Effect.failCause(cause),
      );
    });

const PROBES = new Set(["/v1/ready", "/v1/live"]);

/** Readiness can return 503 during startup and shutdown. */
export const requestLogLevel = (method: string, path: string, status: number): LogLevel => {
  if (status === 503 && path === "/v1/ready") return "debug";
  if (status >= 500) return "error";
  if (status >= 400) return "info";
  if (PROBES.has(path) || path.startsWith("/assets/") || path.startsWith("/favicon")) {
    return "trace";
  }
  // A waiting CLI claims its pairing every second.
  const asks = path === "/v1/checks" || path === "/v1/auth/pairings/claim";
  if (method === "GET" || method === "HEAD" || method === "OPTIONS" || asks) return "debug";
  return "info";
};

/**
 * Global HTTP security and observability middleware.
 * Checks `Host` first to block DNS rebinding against loopback, then checks `Origin` for CSRF.
 * Applies security headers, `x-request-id`, RFC 9457 normalization, `Cache-Control: no-store`
 * on `/v1/`, structured request logging, and route-template metrics to every response.
 */
export const layer = (options: Options) =>
  HttpRouter.middleware(
    Effect.gen(function* () {
      const logger = yield* Logger;
      const domains = yield* Domains;
      const updates = yield* SelfUpdate;
      const origins = allowedOrigins(options);
      const hosts = new Set(Arr.map(Arr.fromIterable(origins), (origin) => new URL(origin).host));
      const headers = securityHeaders(origins);

      const finish =
        (started: number, requestId: string, operations: () => ReadonlyArray<Ids.OperationId>) =>
        (
          request: HttpServerRequest.HttpServerRequest,
          response: HttpServerResponse.HttpServerResponse,
        ) =>
          Effect.gen(function* () {
            const path = pathOf(request.url);
            const finished = yield* Clock.currentTimeMillis;
            const initiated = operations();
            yield* logger.emit(
              "http.request",
              {
                requestId,
                method: request.method,
                path,
                status: response.status,
                durationMs: finished - started,
                ...(initiated.length === 0 ? {} : { operationId: Arr.join(initiated, ",") }),
              },
              requestLogLevel(request.method, path, response.status),
            );
            yield* Metrics.httpRequest({
              method: request.method,
              route: routeOf(request.method, path),
              status: response.status,
              durationMs: finished - started,
            });
            const named = yield* finishProblem(
              path === MCP_PATH ? response : normalizeProblem(response),
              requestId,
              domains.panelHostname,
            );
            // Every answer gets the panel's policy, but a file shown inline its sandbox.
            const media = named.headers["content-security-policy"] === MEDIA_POLICY;
            const guarded = HttpServerResponse.setHeaders(named, {
              ...headers,
              ...(media ? { "content-security-policy": MEDIA_POLICY } : {}),
              [REQUEST_ID_HEADER]: requestId,
            });
            return Str.startsWith("/v1/")(path)
              ? HttpServerResponse.setHeaders(guarded, NO_STORE)
              : guarded;
          });

      // Admit the configured panel hostname dynamically because the gateway proxies it over HTTPS with its Host preserved.
      const refusalOf = (request: HttpServerRequest.HttpServerRequest) =>
        Effect.map(domains.panelHostname, (panel) => {
          const host = Str.toLowerCase(request.headers["host"] ?? "");
          if (!hosts.has(host) && host !== panel) return "unknown host";
          return originRefusal(request, origins, panel === null ? undefined : `https://${panel}`);
        });

      return (httpEffect: Effect.Effect<HttpServerResponse.HttpServerResponse, Types.unhandled>) =>
        Effect.flatMap(Ids.unprefixed(), (requestId) =>
          Initiated.tracking((operations) =>
            Effect.gen(function* () {
              const request = yield* HttpServerRequest.HttpServerRequest;
              const started = yield* Clock.currentTimeMillis;
              const answered = Effect.gen(function* () {
                const refusal = yield* refusalOf(request);
                if (refusal !== undefined) {
                  return refuse(refusal === "unknown host" ? 421 : 403, refusal);
                }
                if (changes(request)) {
                  const settling = yield* updates.settling;
                  if (Option.isSome(settling)) return settlingResponse(settling.value);
                }
                return yield* httpEffect;
              }).pipe(answerDefects(logger));
              // Added once the route is done, however it ends, so it follows the route's own
              // handlers (Effect's MCP 202 and 404 among them) and sees what is really sent.
              return yield* Effect.onExit(answered, () =>
                HttpEffect.appendPreResponseHandler(finish(started, requestId, operations)),
              );
            }),
          ).pipe(Effect.annotateLogs("requestId", requestId)),
        );
    }),
    { global: true },
  );
