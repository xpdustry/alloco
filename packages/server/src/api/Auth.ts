import { Access, Api, CurrentPrincipal, Errors, SESSION_COOKIE } from "@alloco/contract";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { HttpEffect, HttpServerRequest, HttpServerResponse } from "effect/http";
import { HttpApiBuilder } from "effect/http-api";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import { SqlClient } from "effect/sql";
import * as Str from "effect/String";

import { Authenticator } from "#access/Authenticator.ts";
import { Authorizer } from "#access/Authorizer.ts";
import { Memberships } from "#access/Memberships.ts";
import * as Users from "#access/Users.ts";
import { Domains } from "#catalog/Domains.ts";
import { CaddySync } from "#gateway/CaddySync.ts";
import * as GatewayConfig from "#gateway/Config.ts";
import { NotFound } from "#store/Errors.ts";
import * as Rows from "#store/Rows.ts";
import { LoginThrottle } from "#system/LoginThrottle.ts";

import { approved } from "./Callers.ts";
import { problems, problemsThrottled, settled } from "./ProblemMap.ts";

const LOOPBACK_PEERS = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
const PROXY_TOKEN = Str.toLowerCase(GatewayConfig.PROXY_TOKEN_HEADER);
const CLIENT_IP = Str.toLowerCase(GatewayConfig.CLIENT_IP_HEADER);

/**
 * Resolves the client IP for login throttling.
 * Accepts the forwarded client IP header only from loopback peers presenting this boot's gateway
 * proxy token, where Caddy sets `{http.vars.client_ip}` from verified Cloudflare peers or the remote peer.
 */
const clientAddress = (
  request: HttpServerRequest.HttpServerRequest,
  verifyProxy: (presented: string | undefined) => boolean,
) => {
  const peer = Option.getOrElse(request.remoteAddress, () => "unknown");
  const forwarded = request.headers[CLIENT_IP];
  if (
    LOOPBACK_PEERS.has(peer) &&
    verifyProxy(request.headers[PROXY_TOKEN]) &&
    forwarded !== undefined
  ) {
    const trimmed = Str.trim(forwarded);
    if (trimmed !== "") return trimmed;
  }
  return peer;
};

const cookieOptions = (secure: boolean) =>
  ({ httpOnly: true, secure, sameSite: "lax", path: "/" }) as const;

/**
 * Marks session cookies `Secure` when `secureCookies` is enabled or a panel hostname is configured
 * (which the gateway serves over HTTPS).
 */
export const layer = (options: { readonly secureCookies: boolean }) =>
  HttpApiBuilder.group(
    Api,
    "auth",
    Effect.fn("Auth.handlers")(function* (handlers) {
      const authenticator = yield* Authenticator;
      const memberships = yield* Memberships;
      const authorizer = yield* Authorizer;
      const gateway = yield* CaddySync;
      const domains = yield* Domains;
      const throttle = yield* LoginThrottle;
      const cookieNow = Effect.map(domains.panelHostname, (panel) =>
        cookieOptions(options.secureCookies || panel !== null),
      );

      return handlers
        .handle("bootstrap", ({ payload }) =>
          problems(
            authenticator.bootstrap({
              token: Redacted.make(payload.token),
              username: payload.username,
              password: Redacted.make(payload.password),
              organisationName: payload.organisationName,
              budget: payload.budget,
            }),
          ),
        )
        .handle("login", ({ payload }) =>
          Effect.gen(function* () {
            const request = yield* HttpServerRequest.HttpServerRequest;
            const address = clientAddress(request, gateway.verifyProxy);
            const session = yield* problemsThrottled(
              throttle.guard(
                address,
                payload.username,
                authenticator.login(payload.username, Redacted.make(payload.password), {
                  userAgent: request.headers["user-agent"] ?? null,
                  ip: address === "unknown" ? null : address,
                }),
                (error) => error._tag === "InvalidCredentials",
              ),
            ).pipe(
              Effect.tapError((problem) =>
                problem._tag === "TooManyRequests"
                  ? HttpEffect.appendPreResponseHandler((_request, response) =>
                      Effect.succeed(
                        HttpServerResponse.setHeader(
                          response,
                          "retry-after",
                          String(problem.retryAfterSeconds),
                        ),
                      ),
                    )
                  : Effect.void,
              ),
            );
            const expires = DateTime.toDateUtc(session.expiresAt);
            const cookie = yield* cookieNow;
            yield* HttpEffect.appendPreResponseHandler((_request, response) =>
              Effect.orDie(
                HttpServerResponse.setCookie(
                  response,
                  SESSION_COOKIE,
                  Redacted.value(session.secret),
                  {
                    ...cookie,
                    expires,
                  },
                ),
              ),
            );
            return {
              person: session.person,
              sessionId: session.principal.id,
              expiresAt: session.expiresAt,
            };
          }),
        )
        .handle("logout", () =>
          Effect.gen(function* () {
            const principal = yield* CurrentPrincipal;
            if (principal.kind !== "session") {
              return yield* Errors.Forbidden.make({
                detail: "Tokens cannot sign out. Revoke the token instead.",
                missing: [{ kind: "person" }],
              });
            }
            yield* problems(authenticator.logout(principal.id));
            const cookie = yield* cookieNow;
            yield* HttpEffect.appendPreResponseHandler((_request, response) =>
              Effect.orDie(HttpServerResponse.expireCookie(response, SESSION_COOKIE, cookie)),
            );
          }),
        )
        .handle("me", () =>
          Effect.gen(function* () {
            const principal = yield* CurrentPrincipal;
            const seen = yield* problems(
              authorizer.read(principal, (viewer) =>
                SqlClient.SqlClient.use((sql) =>
                  sql`
                  SELECT id AS person_id, username, node_admin FROM persons
                  WHERE id = ${viewer.actor.personId}
                `.pipe(
                    Rows.all(Users.PersonRow),
                    Effect.flatMap(
                      Rows.firstOr(() => NotFound.make({ resource: viewer.actor.personId })),
                    ),
                  ),
                ),
              ),
            );
            const me: typeof Access.Me.Type = {
              cursor: seen.cursor,
              person: Users.summaryOf(seen.value),
              sessionId: principal.kind === "session" ? principal.id : null,
              tokenId: principal.kind === "token" ? principal.id : null,
            };
            return me;
          }),
        )
        .handle("listSessions", () =>
          Effect.flatMap(CurrentPrincipal, (principal) =>
            problems(authenticator.listSessions(principal)).pipe(
              Effect.map(({ cursor, value }) => ({ cursor, sessions: value })),
            ),
          ),
        )
        .handle("revokeSession", ({ headers, params }) =>
          Effect.flatMap(CurrentPrincipal, (principal) =>
            settled(authenticator.revokeSession(principal, params.sessionId, approved(headers))),
          ),
        )
        .handle("acceptInvite", ({ headers, payload }) =>
          Effect.flatMap(CurrentPrincipal, (principal) =>
            settled(
              memberships.acceptInvite(
                Redacted.make(payload.code),
                { kind: "existing", principal },
                approved(headers),
              ),
            ),
          ),
        )
        .handle("previewInvite", ({ query }) =>
          problems(memberships.previewInvite(Redacted.make(query.code))),
        )
        .handle("signUp", ({ payload }) =>
          problems(
            memberships
              .acceptInvite(Redacted.make(payload.code), {
                kind: "new",
                username: payload.username,
                password: Redacted.make(payload.password),
              })
              .pipe(Effect.catchTags({ ApprovalRequired: Effect.die })),
          ),
        );
    }),
  );
