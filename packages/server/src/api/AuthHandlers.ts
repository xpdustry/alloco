import { Api, CurrentPrincipal, Errors, type Principal, SESSION_COOKIE } from "@alloco/contract";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { HttpEffect, HttpServerRequest, HttpServerResponse } from "effect/http";
import { HttpApiBuilder } from "effect/http-api";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import { Authenticator } from "#access/Authenticator.ts";
import { Authorizer } from "#access/Authorizer.ts";
import { Credentials } from "#access/Credentials.ts";
import { Memberships } from "#access/Memberships.ts";
import { visibleOrganisations } from "#access/Organisations.ts";
import * as People from "#access/People.ts";
import * as Pins from "#access/Pins.ts";
import { hasPins, pinsOf } from "#access/Pins.ts";
import * as Tokens from "#access/Tokens.ts";
import { CaddySync } from "#domains/CaddySync.ts";
import { Domains } from "#domains/Domains.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { NotFound } from "#store/StoreErrors.ts";
import { LoginThrottle } from "#system/LoginThrottle.ts";
import { Pairings } from "#system/Pairings.ts";

import { clientAddress, sayingWhen } from "./ClientAddress.ts";
import * as HandlerContext from "./HandlerContext.ts";
import { type Known, problems } from "./ProblemMap.ts";

const MeRow = Schema.Struct({
  ...People.PersonRow.fields,
  follows_owner: Schema.Literals([0, 1]),
  viewer_username: Schema.NullOr(Schema.String),
});

type Person = Extract<Principal, { readonly kind: "session" }>;
const isPerson = (principal: Principal): principal is Person => principal.kind === "session";

/** Only a person pairs a CLI: a token would hand its own reach to whoever shows a code. */
const asPerson = Effect.filterOrElse(CurrentPrincipal, isPerson, () =>
  Errors.Forbidden.make({
    detail: "Only a signed-in person connects an agent.",
    missing: [{ kind: "person" }],
  }),
);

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
      const credentials = yield* Credentials;
      const memberships = yield* Memberships;
      const pairings = yield* Pairings;
      const users = yield* People.People;
      const authorizer = yield* Authorizer;
      const { call, snapshot, spread, provide } = yield* HandlerContext.make;
      const gateway = yield* CaddySync;
      const domains = yield* Domains;
      const throttle = yield* LoginThrottle;
      const cookieNow = Effect.map(domains.panelHostname, (panel) =>
        cookieOptions(options.secureCookies || panel !== null),
      );

      /** Counts wrong codes like wrong passwords, in windows of their own. */
      const withCode = Effect.fn("Auth.withCode")(function* <A, E extends Known, R>(
        principal: Person,
        attempt: Effect.Effect<A, E, R>,
      ) {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const address = clientAddress(request, gateway.verifyProxy);
        return yield* throttle
          .guard(
            `pairing:${address}`,
            `pairing:${principal.id}`,
            attempt,
            (error) => error._tag === "PairingInvalid",
          )
          .pipe(problems, sayingWhen);
      });

      /** Answers an agent for the account, yes or no: only for whoever may mint it a token. */
      const deciding = <A, E extends Known, R>(
        decide: (principal: Person) => Effect.Effect<A, E, R>,
      ) =>
        Effect.flatMap(asPerson, (principal) =>
          withCode(
            principal,
            Effect.andThen(
              authorizer.admits(principal, [{ action: "token.mint", targets: { grants: [] } }]),
              decide(principal),
            ),
          ),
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
            const { remember = true } = payload;
            const request = yield* HttpServerRequest.HttpServerRequest;
            const address = clientAddress(request, gateway.verifyProxy);
            const session = yield* problems(
              throttle.guard(
                address,
                payload.username,
                authenticator.login(
                  payload.username,
                  Redacted.make(payload.password),
                  {
                    userAgent: request.headers["user-agent"] ?? null,
                    ip: address === "unknown" ? null : address,
                  },
                  remember,
                ),
                (error) => error._tag === "InvalidCredentials",
              ),
            ).pipe(sayingWhen);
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
                    ...(remember ? { expires } : {}),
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
            // A token signs out by revoking itself, and nothing else of its owner's.
            if (principal.kind === "token") {
              return yield* provide(problems(Tokens.revokeSelf(principal.id)));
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
                Effect.gen(function* () {
                  const sql = yield* ReadSql;
                  const row = yield* sql`
                    SELECT p.id AS person_id, p.username, coalesce(t.follows_owner, 0) AS follows_owner,
                      v.username AS viewer_username
                    FROM person p
                    LEFT JOIN person v ON v.id = ${viewer.viewing?.by ?? null}
                    LEFT JOIN token t ON t.id = ${principal.kind === "token" ? principal.id : null}
                    WHERE p.id = ${viewer.actor.personId}
                  `.pipe(
                    Rows.all(MeRow),
                    Effect.flatMap(
                      Rows.firstOr(() => NotFound.make({ resource: viewer.actor.personId })),
                    ),
                  );
                  return {
                    person: People.summaryOf(row),
                    sessionId: principal.kind === "session" ? principal.id : null,
                    tokenId: principal.kind === "token" ? principal.id : null,
                    followsOwner: row.follows_owner === 1,
                    node: viewer.node,
                    viewing:
                      viewer.viewing === null || row.viewer_username === null
                        ? null
                        : {
                            by: { id: viewer.viewing.by, username: row.viewer_username },
                            until: DateTime.makeUnsafe(viewer.viewing.until),
                          },
                    organisations: yield* visibleOrganisations(viewer),
                    pins: hasPins(viewer.actor)
                      ? yield* pinsOf(viewer.actor)
                      : { projects: [], files: [] },
                  };
                }),
              ),
            );
            return { cursor: seen.cursor, ...seen.value };
          }),
        )
        .handle("stopViewing", () =>
          Effect.flatMap(CurrentPrincipal, (principal) =>
            // A token never views as anyone.
            principal.kind === "token" ? Effect.void : problems(users.stopViewing(principal.id)),
          ),
        )
        .handle("listPins", () => spread(Pins.list))
        .handle("updatePin", ({ payload }) => call(Pins.update, payload))
        .handle("listSessions", () => snapshot("sessions", authenticator.listSessions))
        .handle("revokeSession", ({ params }) =>
          call(authenticator.revokeSession, params.sessionId),
        )
        .handle("acceptInvite", ({ payload }) =>
          Effect.flatMap(CurrentPrincipal, (principal) =>
            problems(
              memberships.acceptInvite(Redacted.make(payload.code), {
                kind: "existing",
                principal,
              }),
            ),
          ),
        )
        .handle("startPairing", ({ payload }) =>
          Effect.gen(function* () {
            const request = yield* HttpServerRequest.HttpServerRequest;
            const address = clientAddress(request, gateway.verifyProxy);
            return yield* pairings.start(payload.name, address).pipe(problems, sayingWhen);
          }),
        )
        .handle("claimPairing", ({ payload }) =>
          problems(pairings.claim(Redacted.make(payload.pollKey))),
        )
        .handle("previewPairing", ({ payload }) =>
          Effect.flatMap(asPerson, (principal) =>
            withCode(principal, pairings.preview(payload.code)),
          ),
        )
        .handle("approvePairing", ({ payload }) =>
          deciding((principal) =>
            pairings.approve(
              payload.code,
              provide(Tokens.mint(principal, payload.token)).pipe(
                Effect.provideService(Credentials, credentials),
              ),
            ),
          ),
        )
        .handle("denyPairing", ({ payload }) => deciding(() => pairings.deny(payload.code)))
        .handle("previewInvite", ({ query }) =>
          problems(memberships.previewInvite(Redacted.make(query.code))),
        )
        .handle("signUp", ({ payload }) =>
          problems(
            memberships.acceptInvite(Redacted.make(payload.code), {
              kind: "new",
              username: payload.username,
              password: Redacted.make(payload.password),
            }),
          ),
        );
    }),
  );
