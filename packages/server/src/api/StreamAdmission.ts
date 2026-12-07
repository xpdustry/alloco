import { Errors } from "@alloco/contract";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type { HttpServerRequest } from "effect/http";
import * as Schema from "effect/Schema";
import { SqlClient } from "effect/sql";
import * as Str from "effect/String";

import { Authenticator } from "#access/Authenticator.ts";
import type { Principal } from "#access/PrincipalLoader.ts";
import * as Rows from "#store/Rows.ts";

import { problems } from "./ProblemMap.ts";
import { credentialOf } from "./Security.ts";

const ExpiryRow = Schema.Struct({ expires_at: Schema.NullOr(Schema.Int) });

export const expiryOf = (principal: Principal) =>
  SqlClient.SqlClient.use((sql) =>
    (principal.kind === "session"
      ? sql`SELECT expires_at FROM sessions WHERE id = ${principal.id}`
      : sql`SELECT expires_at FROM tokens WHERE id = ${principal.id}`
    ).pipe(
      Rows.all(ExpiryRow),
      Effect.map(([row]) => row?.expires_at ?? null),
    ),
  );

export const authenticate = Effect.fn("StreamAdmission.authenticate")(function* (
  request: HttpServerRequest.HttpServerRequest,
) {
  const authenticator = yield* Authenticator;
  const credential = credentialOf(request);
  if (credential === undefined) return yield* Errors.Unauthenticated.make({});
  return yield* problems(
    credential.kind === "bearer"
      ? authenticator.authenticateBearer(credential.secret)
      : authenticator.authenticateCookie(credential.secret),
  );
});

export const untilExpiry = (expiresAt: number | null) =>
  expiresAt === null
    ? Effect.never
    : Effect.flatMap(Clock.currentTimeMillis, (now) =>
        Effect.sleep(Duration.millis(Math.max(0, expiresAt - now))),
      );

export const queryOf = (request: HttpServerRequest.HttpServerRequest) =>
  new URLSearchParams(Str.split(request.url, "?")[1] ?? "");
