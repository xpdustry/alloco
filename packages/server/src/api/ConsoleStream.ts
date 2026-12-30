/**
 * Upgrades `GET /api/units/:unitId/console` to a WebSocket: the lines after the client's cursor,
 * then live ones, and the commands it sends. Lines are sent a batch at a time, each once the
 * caller is found to still read the console, so none follows the loss of that right.
 */
import { Console, Permissions } from "@alloco/contract";
import { EventBus } from "@alloco/core/events/EventBus.ts";
import * as Loops from "@alloco/core/fibers/Loops.ts";
import * as Spans from "@alloco/core/fibers/Spans.ts";
import { ConsoleBroker } from "@alloco/runtime/console/ConsoleBroker.ts";
import type * as Ring from "@alloco/runtime/console/ConsoleRingBuffer.ts";
import * as Effect from "effect/Effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Socket from "effect/socket/Socket";
import * as Stream from "effect/Stream";

import { Authorizer } from "#access/Authorizer.ts";
import { ConsoleHistory } from "#units/ConsoleHistory.ts";

import { authenticate, closeOf, Ended, queryOf, unitOf, untilEnded } from "./Admission.ts";
import { commandSender, lineOf, readPage } from "./ConsoleHandlers.ts";
import { problemResponse } from "./HttpSecurity.ts";
import { concealed, problems } from "./ProblemMap.ts";
import { CONSOLE_PATH } from "./RouteNames.ts";
import { strayKeys } from "./UndeclaredFields.ts";
import * as WebSocketTransport from "./WebSocketTransport.ts";

const decodeAfter = Schema.decodeUnknownOption(
  Schema.FiniteFromString.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0)),
);

/** How long a command waits for a container that just started to attach its console. */
const ATTACH_WAIT_MS = 2000;
const TAIL = 200;

const encodeFrame = Schema.encodeEffect(Schema.fromJsonString(Console.ConsoleServerFrame));
const decodeCommand = Schema.decodeUnknownOption(Schema.fromJsonString(Console.ConsoleClientFrame));

type Refusal = Extract<Console.ConsoleServerFrame, { readonly type: "error" }>["code"];

const MESSAGES: Readonly<Record<Refusal, string>> = {
  forbidden: `Sending to this console needs “${Permissions.permissionOf("console.send").label}”.`,
  not_attached: "The server is not running, so its console takes nothing.",
  write_failed: "The server's console did not take the command.",
  invalid_frame: `Send {"type":"command","line":"…"}, with one command per line.`,
  frame_too_large: `A message holds at most ${WebSocketTransport.MAX_INBOUND_BYTES} bytes.`,
};

const refusal = (code: Refusal, message = MESSAGES[code]): Console.ConsoleServerFrame => ({
  type: "error",
  code,
  message,
});

export const layer = HttpRouter.use(
  Effect.fn("ConsoleStream.route")(function* (router) {
    const authorizer = yield* Authorizer;
    const broker = yield* ConsoleBroker;
    const bus = yield* EventBus;
    const sends = yield* ConsoleHistory;
    const send = commandSender(authorizer, broker, sends);

    const handle = Effect.fn("ConsoleStream.handle")(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const principal = yield* authenticate();
      const unit = yield* unitOf;
      const rawAfter = queryOf(request).get("after");
      const after = rawAfter === null ? undefined : Option.getOrNull(decodeAfter(rawAfter));
      if (after === null || strayKeys(request, ["after"]).length > 0) {
        return problemResponse(
          400,
          "bad-request",
          "Invalid query",
          "Pass only after, a line's seq.",
        );
      }
      if (!WebSocketTransport.isWebSocket(request)) {
        return problemResponse(426, "upgrade-required", "Upgrade to a WebSocket.");
      }
      const standing = Effect.map(
        authorizer.read(principal, (viewer) =>
          Effect.as(viewer.require("console.read", { unit }), viewer.expiresAt),
        ),
        ({ value }) => value,
      );
      const weigh = Effect.mapError(standing, () => Ended.make({ ending: "forbidden" })).pipe(
        Spans.ownTrace("ConsoleStream.weigh"),
      );
      // Subscribed before anything is read, so nothing falls between that and what follows.
      const signals = yield* bus.subscribe({});
      const printed = yield* Effect.flatMap(broker.subscribe(unit), Stream.toPull);
      const expiresAt = yield* problems(standing).pipe(concealed(unit));
      const socket = yield* WebSocketTransport.upgrade(request);
      const pull = yield* Socket.readerString(socket);
      const writer = yield* socket.writer;
      const write = (frame: Console.ConsoleServerFrame) =>
        Effect.flatMap(Effect.orDie(encodeFrame(frame)), writer.write);

      let latest = 0;
      const skipTo = Effect.fnUntraced(function* (seq: number) {
        if (seq > latest) yield* write({ type: "gap", from: latest + 1, to: seq });
        latest = Math.max(latest, seq);
      });
      const show = Effect.fnUntraced(function* (lines: ReadonlyArray<Ring.ConsoleLine>) {
        yield* weigh;
        for (const line of lines) {
          if (line.seq <= latest) continue;
          yield* skipTo(line.seq - 1);
          yield* write({ type: "line", ...lineOf(line) });
          latest = line.seq;
        }
      });
      const replay = Effect.gen(function* () {
        const limit = after === undefined ? TAIL : Console.MAX_OUTPUT_LIMIT;
        const page = yield* Effect.orDie(readPage(broker, unit, after, limit));
        latest = Math.min(after ?? (page.lines[0]?.seq ?? page.lastSeq + 1) - 1, page.lastSeq);
        yield* show(page.lines);
        yield* skipTo(page.lastSeq);
        yield* write({ type: "ready", latestSeq: latest });
      });

      const sent = (line: string) =>
        Effect.map(send(principal, unit, line), (seq): Console.ConsoleServerFrame => ({
          type: "sent",
          seq,
        }));
      const answerTo = Effect.fnUntraced(function* (text: string) {
        if (Buffer.byteLength(text) > WebSocketTransport.MAX_INBOUND_BYTES) {
          return refusal("frame_too_large");
        }
        const command = decodeCommand(text);
        if (Option.isNone(command)) return refusal("invalid_frame");
        const { line } = command.value;
        return yield* sent(line).pipe(
          Effect.catchTags({
            ConsoleNotAttached: () =>
              Effect.andThen(broker.awaitAttached(unit, ATTACH_WAIT_MS), sent(line)),
          }),
          Effect.catchTags({
            ConsoleNotAttached: () => Effect.succeed(refusal("not_attached")),
            ConsoleCommandTooLong: ({ message }) =>
              Effect.succeed(refusal("write_failed", message)),
            ConsoleWriteFailed: () => Effect.succeed(refusal("write_failed")),
          }),
          Effect.orElseSucceed(() => refusal("forbidden")),
        );
      }, Spans.ownTrace("ConsoleStream.command"));
      const commands = Effect.flatMap(pull, (texts) =>
        Effect.forEach(texts, (text) => Effect.flatMap(answerTo(text), write), {
          concurrency: 1,
          discard: true,
        }),
      );

      const session = Effect.andThen(
        replay,
        Effect.raceFirst(Loops.forever(Effect.flatMap(printed, show)), Loops.forever(commands)),
      );
      const ended = untilEnded({
        expiresAt,
        signals,
        concerns: ({ type }) => type === "rights.changed" || type === "resource.deleted",
        weigh,
      });
      yield* Effect.raceFirst(ended, session).pipe(
        Effect.catchTags({
          Ended: ({ ending }) => Effect.ignore(writer.write(closeOf(ending))),
          SocketError: () => Effect.void,
          Done: () => Effect.void,
        }),
        // A session stays open for hours: under the request's span, all of it would be one trace.
        Spans.apart,
      );
      return HttpServerResponse.empty();
    });

    yield* router.add("GET", CONSOLE_PATH, handle());
  }),
);
