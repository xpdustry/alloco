import { Errors } from "@alloco/contract";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type { HttpServerRequest } from "effect/http";
import * as Str from "effect/String";

import { Authenticator } from "#access/Authenticator.ts";

import { credentialOf } from "./HttpSecurity.ts";
import { problems } from "./ProblemMap.ts";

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
