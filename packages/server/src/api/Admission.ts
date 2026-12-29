/** Who is asking, on an API route or a stream, and how long what admitted a stream holds. */
import { Authentication, CurrentPrincipal, Errors, type Events, Ids } from "@alloco/contract";
import type { Signal } from "@alloco/core/events/EventBus.ts";
import type * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { HttpRouter, HttpServerRequest, type HttpServerResponse } from "effect/http";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Socket from "effect/socket/Socket";
import * as Str from "effect/String";

import { Authenticator } from "#access/Authenticator.ts";

import { credentialOf } from "./HttpSecurity.ts";
import { problems } from "./ProblemMap.ts";

/** A store failure is a defect, not a 401: signing in again would not help. */
export const authenticate = Effect.fn("Admission.authenticate")(function* () {
  const authenticator = yield* Authenticator;
  const request = yield* HttpServerRequest.HttpServerRequest;
  const credential = credentialOf(request);
  if (credential === undefined) return yield* Errors.Unauthenticated.make({});
  return yield* problems(
    credential.kind === "bearer"
      ? authenticator.authenticateBearer(credential.secret)
      : authenticator.authenticateCookie(credential.secret),
  );
});

/** `credentialOf` says which of the two schemes a request is judged by, so both ask it. */
export const layer = Layer.effect(
  Authentication,
  Effect.gen(function* () {
    const authenticator = yield* Authenticator;
    const admit = <E, R>(httpEffect: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>) =>
      Effect.provideServiceEffect(
        httpEffect,
        CurrentPrincipal,
        Effect.provideService(authenticate(), Authenticator, authenticator),
      );
    return Authentication.of({ bearer: admit, cookie: admit });
  }),
);

export const queryOf = (request: HttpServerRequest.HttpServerRequest) =>
  new URLSearchParams(Str.split(request.url, "?")[1] ?? "");

const decodeUnit = Schema.decodeUnknownEffect(Ids.UnitId);

export const unitOf = Effect.flatMap(HttpRouter.params, ({ unitId = "" }) =>
  Effect.mapError(decodeUnit(unitId), () => Errors.NotFound.make({ id: unitId })),
);

export const untilExpiry = (expiresAt: number | null) =>
  expiresAt === null
    ? Effect.never
    : Effect.flatMap(Clock.currentTimeMillis, (now) =>
        Effect.sleep(Duration.millis(Math.max(0, expiresAt - now))),
      );

const ENDINGS = {
  forbidden: { code: 1008, reason: "forbidden" },
  expired: { code: 1008, reason: "expired" },
  overflow: { code: 1013, reason: "overflow" },
} as const;

/** Why the node ends a WebSocket. */
export class Ended extends Schema.TaggedError<Ended>()("Ended", {
  ending: Schema.Literals(["forbidden", "expired", "overflow"]),
}) {}

export const closeOf = (ending: Ended["ending"]) =>
  new Socket.CloseEvent(ENDINGS[ending].code, ENDINGS[ending].reason);

/**
 * Weighs what admitted a stream again on each event that `concerns` it and as its credential ends,
 * until it no longer holds. `weigh` answers when the credential ends, `null` for never.
 */
export const untilEnded = Effect.fnUntraced(function* (standing: {
  readonly expiresAt: number | null;
  readonly signals: Queue.Dequeue<Signal, Cause.Done>;
  readonly concerns: (event: Events.CommittedEvent) => boolean;
  readonly weigh: Effect.Effect<number | null, Ended>;
}) {
  const next = Effect.catchTags(Queue.take(standing.signals), { Done: () => Effect.never });
  let { expiresAt } = standing;
  for (;;) {
    const signal = yield* Effect.raceFirst(next, Effect.as(untilExpiry(expiresAt), undefined));
    if (signal?._tag === "overflow" || signal?._tag === "reset") {
      return yield* Ended.make({ ending: "overflow" });
    }
    if (signal !== undefined && (signal._tag !== "event" || !standing.concerns(signal.event))) {
      continue;
    }
    expiresAt = yield* Effect.mapError(standing.weigh, (ended) =>
      signal === undefined && ended.ending === "forbidden"
        ? Ended.make({ ending: "expired" })
        : ended,
    );
    const now = yield* Clock.currentTimeMillis;
    if (expiresAt !== null && expiresAt <= now) return yield* Ended.make({ ending: "expired" });
  }
});
