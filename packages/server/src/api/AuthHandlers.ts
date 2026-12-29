import {
  Api,
  CurrentPrincipal,
  Errors,
  Ids,
  type Principal,
  SESSION_COOKIE,
} from "@alloco/contract";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { HttpEffect, HttpServerRequest, HttpServerResponse } from "effect/http";
import { HttpApiBuilder } from "effect/http-api";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import { Authenticator } from "#access/Authenticator.ts";
import { Authorizer, type Viewer } from "#access/Authorizer.ts";
import { Memberships } from "#access/Memberships.ts";
import { visibleOrganisations } from "#access/Organisations.ts";
import * as People from "#access/People.ts";
import * as Pins from "#access/Pins.ts";
import { Tokens } from "#access/Tokens.ts";
import { CaddySync } from "#domains/CaddySync.ts";
import { Domains } from "#domains/Domains.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { LoginThrottle } from "#system/LoginThrottle.ts";
import { Pairings } from "#system/Pairings.ts";

import { clientAddress, sayingWhen } from "./ClientAddress.ts";
import { as, by, flat } from "./HandlerContext.ts";
import { type Known, problems } from "./ProblemMap.ts";

const MeRow = Schema.Struct({
  id: Ids.PersonId,
  username: Schema.String,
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

/** Who the caller is, whom they see the node as, and what they hold. */
const meOf = Effect.fnUntraced(function* (who: Principal, viewer: Viewer) {
  const sql = yield* ReadSql;
  const token = who.kind === "token" ? who.id : null;
  const row = yield* sql`
    SELECT p.id, p.username, coalesce(t.follows_owner, 0) AS follows_owner,
      v.username AS viewer_username
    FROM person p
    LEFT JOIN person v ON v.id = ${viewer.viewing?.by ?? null}
    LEFT JOIN token t ON t.id = ${token}
    WHERE p.id = ${viewer.actor.personId}
  `.pipe(Rows.one(MeRow));
  return {
    person: { id: row.id, username: row.username },
    sessionId: who.kind === "session" ? who.id : null,
    tokenId: token,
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
    pins: Pins.hasPins(viewer.actor)
      ? yield* Pins.pinsOf(viewer.actor)
      : { projects: [], files: [] },
  };
});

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
      const pairings = yield* Pairings;
      const tokens = yield* Tokens;
      const users = yield* People.People;
      const authorizer = yield* Authorizer;
      const gateway = yield* CaddySync;
      const domains = yield* Domains;
      const throttle = yield* LoginThrottle;
      const cookieNow = Effect.map(
        domains.panelHostname,
        (panel) =>
          ({
            httpOnly: true,
            secure: options.secureCookies || panel !== null,
            sameSite: "lax",
            path: "/",
          }) as const,
      );

      /** Counts wrong codes like wrong passwords, in windows of their own. */
      const withCode = Effect.fn("Auth.withCode")(function* <A, E extends Known, R>(
        attempt: (person: Person) => Effect.Effect<A, E, R>,
      ) {
        const person = yield* asPerson;
        const address = yield* clientAddress(gateway);
        return yield* throttle
          .guard(
            `pairing:${address}`,
            `pairing:${person.id}`,
            attempt(person),
            (error) => error._tag === "PairingInvalid",
          )
          .pipe(problems, sayingWhen);
      });

      /** Answers an agent for the account, yes or no: only for whoever may mint it a token. */
      const deciding = <A, E extends Known, R>(
        decide: (person: Person) => Effect.Effect<A, E, R>,
      ) =>
        withCode((person) =>
          Effect.andThen(
            authorizer.admits(person, [{ action: "token.mint", targets: { grants: [] } }]),
            decide(person),
          ),
        );

      return handlers.handleAll({
        bootstrap: ({ payload: { token, password, ...first } }) =>
          problems(
            authenticator.bootstrap({
              ...first,
              token: Redacted.make(token),
              password: Redacted.make(password),
            }),
          ),
        login: Effect.fn("Auth.login")(function* ({
          payload: { username, password, remember = true },
        }) {
          const { headers } = yield* HttpServerRequest.HttpServerRequest;
          const address = yield* clientAddress(gateway);
          const client = {
            userAgent: headers["user-agent"] ?? null,
            ip: address === "unknown" ? null : address,
          };
          const session = yield* throttle
            .guard(
              address,
              username,
              authenticator.login(username, Redacted.make(password), client, remember),
              (error) => error._tag === "InvalidCredentials",
            )
            .pipe(problems, sayingWhen);
          const cookie = yield* cookieNow;
          const expires = remember ? { expires: DateTime.toDateUtc(session.expiresAt) } : {};
          yield* HttpEffect.appendPreResponseHandler((_request, response) =>
            Effect.orDie(
              HttpServerResponse.setCookie(
                response,
                SESSION_COOKIE,
                Redacted.value(session.secret),
                { ...cookie, ...expires },
              ),
            ),
          );
          return {
            person: session.person,
            sessionId: session.principal.id,
            expiresAt: session.expiresAt,
          };
        }),
        // A token signs out by revoking itself, and nothing else of its owner's.
        logout: by((who) =>
          who.kind === "token"
            ? tokens.revokeSelf(who.id)
            : Effect.gen(function* () {
                yield* authenticator.logout(who.id);
                const cookie = yield* cookieNow;
                yield* HttpEffect.appendPreResponseHandler((_request, response) =>
                  Effect.orDie(HttpServerResponse.expireCookie(response, SESSION_COOKIE, cookie)),
                );
              }),
        ),
        me: by((who) => flat(authorizer.read(who, (viewer) => meOf(who, viewer)))),
        // A token never views as anyone.
        stopViewing: by((who) => (who.kind === "token" ? Effect.void : users.stopViewing(who.id))),
        listPins: by((who) => flat(Pins.list(who))),
        updatePin: by((who, { payload }) => Pins.update(who, payload)),
        listSessions: by((who) => authenticator.listSessions(who).pipe(as("sessions"))),
        revokeSession: by((who, { params }) => authenticator.revokeSession(who, params.sessionId)),
        startPairing: ({ payload }) =>
          Effect.flatMap(clientAddress(gateway), (address) =>
            pairings.start(payload.name, address),
          ).pipe(problems, sayingWhen),
        claimPairing: ({ payload }) => problems(pairings.claim(Redacted.make(payload.pollKey))),
        previewPairing: ({ payload }) => withCode(() => pairings.preview(payload.code)),
        approvePairing: ({ payload }) =>
          deciding((person) => pairings.approve(payload.code, tokens.mint(person, payload.token))),
        denyPairing: ({ payload }) => deciding(() => pairings.deny(payload.code)),
        previewInvite: ({ query }) =>
          problems(memberships.previewInvite(Redacted.make(query.code))),
        acceptInvite: by((principal, { payload }) =>
          memberships.acceptInvite(Redacted.make(payload.code), { kind: "existing", principal }),
        ),
        signUp: ({ payload: { code, username, password } }) =>
          problems(
            memberships.acceptInvite(Redacted.make(code), {
              kind: "new",
              username,
              password: Redacted.make(password),
            }),
          ),
      });
    }),
  );
