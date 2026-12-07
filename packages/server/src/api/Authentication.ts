import { Authentication, CurrentPrincipal, Errors, type Principal } from "@alloco/contract";
import * as Effect from "effect/Effect";
import { HttpServerRequest, type HttpServerResponse } from "effect/http";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";

import { Authenticator } from "#access/Authenticator.ts";
import type { Unauthenticated } from "#access/Errors.ts";
import type { StoreFailure } from "#store/Errors.ts";

import { judgedByAuthorization } from "./Security.ts";

const refused = Effect.fail(Errors.Unauthenticated.make({}));

/** Treats store failures as defects instead of 401 so clients are not prompted to sign in again. */
const admitted = <E, R>(
  httpEffect: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>,
  check: Effect.Effect<Principal, Unauthenticated | StoreFailure>,
) =>
  Effect.provideServiceEffect(
    httpEffect,
    CurrentPrincipal,
    check.pipe(
      Effect.catchTags({
        Unauthenticated: () => refused,
        StoreError: Effect.die,
        StoreBusy: Effect.die,
        StoreFull: Effect.die,
      }),
    ),
  );

const make = Effect.gen(function* () {
  const authenticator = yield* Authenticator;
  return Authentication.of({
    bearer: (httpEffect, { credential }) =>
      Redacted.value(credential) === ""
        ? refused
        : admitted(httpEffect, authenticator.authenticateBearer(credential)),
    cookie: (httpEffect, { credential }) =>
      Effect.flatMap(HttpServerRequest.HttpServerRequest, (request) =>
        Redacted.value(credential) === "" || judgedByAuthorization(request)
          ? refused
          : admitted(httpEffect, authenticator.authenticateCookie(credential)),
      ),
  });
});

export const layer = Layer.effect(Authentication, make);
