/**
 * Upgrades `GET /v1/units/:unitId/console` to a WebSocket console session.
 * Subscribes to the event bus before authorizing so no rights change slips in before the first
 * frame, and subscribes to the console broker before replaying so no line falls between replay
 * and live output. Cookie-authenticated upgrades require an allowed `Origin` (`Security.ts`).
 */
import { Errors, Ids } from "@alloco/contract";
import { EventBus } from "@alloco/core/events/EventBus.ts";
import * as Spans from "@alloco/core/fibers/Spans.ts";
import { ConsoleBroker } from "@alloco/runtime/console/ConsoleBroker.ts";
import type { MaskedText } from "@alloco/runtime/engine/Masking.ts";
import * as Effect from "effect/Effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";

import { Authorizer } from "#access/Authorizer.ts";
import type { Principal } from "#access/PrincipalLoader.ts";
import { ConsoleHistory } from "#units/ConsoleHistory.ts";

import * as ConsoleSession from "./ConsoleSession.ts";
import { problemResponse } from "./HttpSecurity.ts";
import { concealed, problems } from "./ProblemMap.ts";
import { CONSOLE_PATH } from "./RouteNames.ts";
import { authenticate, queryOf } from "./StreamAdmission.ts";
import { strayKeys } from "./UndeclaredFields.ts";
import * as WebSocketTransport from "./WebSocketTransport.ts";

const decodeUnit = Schema.decodeUnknownOption(Ids.UnitId);
const decodeAfter = Schema.decodeUnknownOption(
  Schema.FiniteFromString.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0)),
);

const isWebSocket = (request: HttpServerRequest.HttpServerRequest) =>
  Str.toLowerCase(request.headers["upgrade"] ?? "") === "websocket";

export const layer = HttpRouter.use(
  Effect.fn("ConsoleStream.route")(function* (router) {
    const authorizer = yield* Authorizer;
    const broker = yield* ConsoleBroker;
    const bus = yield* EventBus;
    const sends = yield* ConsoleHistory;

    const stand = (principal: Principal, unit: Ids.UnitId) =>
      Effect.map(
        authorizer.watch(principal, (viewer) => viewer.require("console.read", { unit })),
        ({ expiresAt }): ConsoleSession.Standing => ({ expiresAt }),
      );

    /** `console.send` is weighed as each command is sent, against the rights held then. */
    const sending = (principal: Principal, unit: Ids.UnitId) =>
      Effect.map(
        authorizer.watch(principal, (viewer, prove) =>
          Effect.andThen(
            viewer.require("console.read", { unit }),
            prove("console.write", { unit }),
          ),
        ),
        ({ expiresAt, value }): ConsoleSession.Sending => ({
          file: Option.getOrNull(
            Option.map(value, (proof) => (line: MaskedText) => sends.file(proof, line)),
          ),
          expiresAt,
        }),
      );

    const handle = Effect.fn("ConsoleStream.handle")(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const rawUnit = (yield* HttpRouter.params)["unitId"] ?? "";
      const principal = yield* authenticate(request);
      const unitId = decodeUnit(rawUnit);
      if (Option.isNone(unitId)) return yield* Errors.NotFound.make({ id: rawUnit });
      if (strayKeys(request, ["after"]).length > 0) {
        return problemResponse(
          400,
          "bad-request",
          "Invalid query",
          "Only the after query parameter is supported.",
        );
      }
      const rawAfter = queryOf(request).get("after");
      const after = rawAfter === null ? Option.none() : decodeAfter(rawAfter);
      if (rawAfter !== null && Option.isNone(after)) {
        return problemResponse(400, "bad-request", "Invalid cursor.", "after is a line's seq.");
      }
      if (!isWebSocket(request)) {
        return problemResponse(426, "upgrade-required", "Upgrade to a WebSocket.");
      }
      const unit = unitId.value;
      // Both subscriptions live in the request scope, which spans the WebSocket session.
      const signals = yield* bus.subscribe({});
      const lines = yield* broker.subscribe(unit);
      const first = yield* problems(stand(principal, unit)).pipe(concealed(unit));
      const socket = yield* WebSocketTransport.upgrade(request);
      yield* ConsoleSession.serve(broker, {
        unitId: unit,
        after: Option.getOrUndefined(after),
        first,
        // A session can stay open for days and rechecks on every rights change on the node: each
        // recheck starts its own trace rather than grow the request's.
        restand: Effect.option(stand(principal, unit)).pipe(
          Spans.ownTrace("ConsoleStream.restand"),
        ),
        sending: Effect.option(sending(principal, unit)),
        signals,
        lines,
        socket,
      });
      return HttpServerResponse.empty();
    });

    yield* router.add("GET", CONSOLE_PATH, handle());
  }),
);
