import { Ids, SESSION_COOKIE } from "@alloco/contract";
import { Logger, type Level as LogLevel } from "@alloco/core/observability/Logger.ts";
import * as Metrics from "@alloco/core/observability/Metrics.ts";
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
import type * as Types from "effect/Types";

import { Domains } from "#domains/Domains.ts";
import * as Initiated from "#ops/InitiatedOperations.ts";
import { isDiskFailure, StoreError } from "#store/StoreErrors.ts";
import { DISK_FAILED, SelfUpdate, type Settling, UNREADABLE_RECORD } from "#system/SelfUpdate.ts";

import { CONSOLE_PATH, MCP_PATH, routeOf } from "./RouteNames.ts";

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

const problemPayload = (status: number, slug: string, title: string, detail?: string) => ({
  type: `${PROBLEM_BASE}/${slug}`,
  title,
  status,
  ...(detail === undefined || detail === "" ? {} : { detail }),
});

const jsonProblem = (status: number, body: object) =>
  HttpServerResponse.jsonUnsafe(body, {
    status,
    contentType: PROBLEM_CONTENT_TYPE,
    headers: NO_STORE,
  });

export const problemResponse = (status: number, slug: string, title: string, detail?: string) =>
  jsonProblem(status, problemPayload(status, slug, title, detail));

const isProblem = (response: HttpServerResponse.HttpServerResponse) =>
  (response.headers["content-type"] ?? "").toLowerCase().startsWith(PROBLEM_CONTENT_TYPE);

const textDetail = (response: HttpServerResponse.HttpServerResponse): string | undefined => {
  if (response.status >= 500 || response.body._tag !== "Uint8Array") return undefined;
  const contentType = (response.headers["content-type"] ?? "text/plain").toLowerCase();
  if (!contentType.startsWith("text/plain")) return undefined;
  return new TextDecoder().decode(response.body.body).trim();
};

/** Gives every 4xx and 5xx an RFC 9457 body, and never the internals of a 5xx. */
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
  panelHostname === null || !link.startsWith("/") ? link : `https://${panelHostname}${link}`;

/** Names the request in the problem, and makes a 403's `extendUrl` absolute. */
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
    ...LOOPBACK_HOSTS.map((host) => `http://${host}:${options.port}`),
    ...options.origins.map((url) => url.origin),
  ]);

const isLoopbackHost = (hostname: string) =>
  hostname === "localhost" || hostname === "[::1]" || /^127(?:\.\d{1,3}){3}$/u.test(hostname);

/**
 * Decided from the configuration, as a proxy can rewrite the request's `Host`. Plain HTTP on
 * loopback cannot carry `Secure` cookies.
 */
export const secureCookies = (options: Options) =>
  !options.origins.every((url) => isLoopbackHost(url.hostname));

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
  const sockets = [...origins]
    .filter((origin) => !new URL(origin).hostname.startsWith("["))
    .map((origin) => ` ws${origin.slice("http".length)}`);
  const policy = [
    "default-src 'none'",
    "script-src 'self'",
    "style-src 'self'",
    "style-src-attr 'unsafe-inline'",
    "img-src 'self' data:",
    "media-src 'self'",
    "font-src 'self'",
    `connect-src 'self'${sockets.join("")}`,
    "manifest-src 'self'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ];
  return {
    "content-security-policy": policy.join("; "),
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
  authorization !== undefined && authorization.slice(0, 7).toLowerCase() === "bearer "
    ? authorization.slice(7).trim()
    : undefined;

/** Strips query parameters so tokens, invite codes, and cursors never appear in request logs. */
const pathOf = (url: string) => url.split("?", 1)[0] ?? url;

/**
 * The CSRF check. Browsers attach cookies cross-site and do not gate WebSockets by CORS, so a
 * change or an upgrade that a cookie may have authenticated has to name its origin.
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
  // `/api/mcp` takes no cookie, so a request without a bearer is refused there as unauthenticated.
  const cookieBorne =
    bearerOf(request.headers["authorization"]) === undefined && pathOf(request.url) !== MCP_PATH;
  const changes = MUTATING.has(request.method) || request.headers["upgrade"] !== undefined;
  return changes && cookieBorne ? "origin required" : undefined;
};

/** What `request` signs in with. Any `Authorization` header decides alone, whatever cookie came along. */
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
  return cookie === undefined || cookie === "" || request.headers["authorization"] !== undefined
    ? undefined
    : { kind: "cookie", secret: Redacted.make(cookie) };
};

/** Seconds a refused change waits before it is tried again: a settling node answers within a minute. */
const SETTLING_RETRY_SECONDS = 5;

/**
 * POSTs that only read, with a body too large or too structured for a query string: the panel asks
 * `/api/checks` on every screen, so refusing it while an update settles greys out every button.
 */
const QUERIES = new Set(["/api/checks", "/api/recipe-checks"]);

/**
 * Changes taken while a restart or update settles: signing in, which a rollback at worst asks
 * again, starting an update or restart, which refuses with `update_in_progress` itself, and the
 * `QUERIES`, which change nothing. Signing out is not one: a rollback would bring back the
 * sessions and tokens it revoked.
 */
const settlesAnyway = (path: string) =>
  path === "/api/auth/login" ||
  path === "/api/system/update" ||
  path === "/api/system/restart" ||
  QUERIES.has(path);

/**
 * Whether `request` would change what a rollback undoes, so waits while an update settles. The
 * console's WebSocket would, as it takes commands.
 */
const changes = (request: HttpServerRequest.HttpServerRequest) => {
  const path = pathOf(request.url);
  return MUTATING.has(request.method)
    ? !settlesAnyway(path)
    : routeOf(request.method, path) === CONSOLE_PATH;
};

const settlingDetail = (kind: Exclude<Settling, "disk">) =>
  kind === "unreadable"
    ? `alloco cannot tell whether an update or restart is still settling. ${UNREADABLE_RECORD}`
    : `alloco is finishing ${kind === "restart" ? "a restart" : "an update"}; try again in a moment. If it does not finish, run \`alloco update resume\` on the host. After a disk error, check the disk and reboot the host first.`;

const unavailable = (service: "node" | "disk", detail: string) =>
  jsonProblem(503, {
    ...problemPayload(503, "unavailable", "Service unavailable", detail),
    service,
  });

/** Trying again does not help here: a person has to. */
const diskFailed = unavailable("disk", DISK_FAILED);

/**
 * Refuses a change while a restart or update has not settled: if it rolls back, the store goes
 * back to its copy from before, and the change, and the record of any operation it began, with it.
 */
const settlingResponse = (kind: Settling) =>
  kind === "disk"
    ? diskFailed
    : HttpServerResponse.setHeader(
        unavailable("node", settlingDetail(kind)),
        "retry-after",
        String(SETTLING_RETRY_SECONDS),
      );

const isStoreError = Schema.is(StoreError);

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

const READY = new Set(["/api/ready", "/v1/ready"]);
const PROBES = new Set([...READY, "/api/live"]);

/** Readiness can return 503 during startup and shutdown. */
export const requestLogLevel = (method: string, path: string, status: number): LogLevel => {
  if (status === 503 && READY.has(path)) return "debug";
  if (status >= 500) return "error";
  if (status >= 400) return "info";
  if (PROBES.has(path) || path.startsWith("/assets/") || path.startsWith("/favicon")) {
    return "trace";
  }
  // A waiting CLI claims its pairing every second.
  const asks = path === "/api/checks" || path === "/api/auth/pairings/claim";
  if (method === "GET" || method === "HEAD" || method === "OPTIONS" || asks) return "debug";
  return "info";
};

/** Guards, logs and counts every request. `Host` comes first, against DNS rebinding to loopback. */
export const layer = (options: Options) =>
  HttpRouter.middleware(
    Effect.gen(function* () {
      const logger = yield* Logger;
      const domains = yield* Domains;
      const updates = yield* SelfUpdate;
      const origins = allowedOrigins(options);
      const hosts = new Set([...origins].map((origin) => new URL(origin).host));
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
                ...(initiated.length === 0 ? {} : { operationId: initiated.join(",") }),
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
            return path.startsWith("/api/")
              ? HttpServerResponse.setHeaders(guarded, NO_STORE)
              : guarded;
          });

      // The gateway proxies the panel's own hostname over HTTPS with its Host kept.
      const refusalOf = (request: HttpServerRequest.HttpServerRequest) =>
        Effect.map(domains.panelHostname, (panel) => {
          const host = (request.headers["host"] ?? "").toLowerCase();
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
