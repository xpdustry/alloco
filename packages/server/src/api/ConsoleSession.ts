/**
 * Runs an admitted console WebSocket session: replays lines after the client's cursor, then
 * streams live output while the caller retains `console.read`.
 * Rechecks standing on every rights change and command, closes on credential expiry or event-bus
 * overflow, and guarantees no frame is sent after a closing signal arrives.
 */
import { Console, Permissions } from "@alloco/contract";
import type { Signal } from "@alloco/core/events/EventBus.ts";
import * as Loops from "@alloco/core/fibers/Loops.ts";
import * as Spans from "@alloco/core/fibers/Spans.ts";
import * as Lease from "@alloco/core/locks/Lease.ts";
import * as LockOrder from "@alloco/core/locks/LockOrder.ts";
import type { ConsoleBroker } from "@alloco/runtime/console/ConsoleBroker.ts";
import type * as Ring from "@alloco/runtime/console/ConsoleRingBuffer.ts";
import type { MaskedText } from "@alloco/runtime/engine/Masking.ts";
import type * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Socket from "effect/socket/Socket";
import * as Stream from "effect/Stream";

import { lineOf, readPage } from "./ConsoleHandlers.ts";
import { untilExpiry } from "./StreamAdmission.ts";
import { MAX_INBOUND_BYTES } from "./WebSocketTransport.ts";

export interface Standing {
  /** When the session's credential ends by the clock; `null` for never. */
  readonly expiresAt: number | null;
}

export interface Sending extends Standing {
  /** Files who sent a line, as the console takes it; `null` without `console.write`. */
  readonly file: ((line: MaskedText) => Effect.Effect<void>) | null;
}

export interface Session {
  readonly unitId: string;
  /** Last `seq` the client holds; omit to replay the recent tail. */
  readonly after: number | undefined;
  readonly first: Standing;
  /** Re-evaluates the caller's standing against the store; returns `None` if `console.read` was lost. */
  readonly restand: Effect.Effect<Option.Option<Standing>>;
  /** As `restand`, weighing `console.write` too: run only for a command about to be sent. */
  readonly sending: Effect.Effect<Option.Option<Sending>>;
  readonly signals: Queue.Dequeue<Signal, Cause.Done>;
  readonly lines: Stream.Stream<Ring.ConsoleLine>;
  readonly socket: Socket.Socket;
}

const Ending = Schema.Literals(["left", "revoked", "expired", "overflow"]);
type Ending = typeof Ending.Type;

class Stopped extends Schema.TaggedError<Stopped>()("Stopped", { ending: Ending }) {}

class Refused extends Schema.TaggedError<Refused>()("Refused", {}) {}

const CLOSES: Readonly<Record<Exclude<Ending, "left">, Socket.CloseEvent>> = {
  revoked: new Socket.CloseEvent(1008, "forbidden"),
  expired: new Socket.CloseEvent(1008, "expired"),
  overflow: new Socket.CloseEvent(1013, "overflow"),
};

/** Grace window for a command to wait while a newly started container attaches its console. */
const ATTACH_WAIT_MS = 2000;

const TAIL = 200;
const REPLAY_LIMIT = Console.MAX_OUTPUT_LIMIT;

const encodeFrame = Schema.encodeEffect(Schema.fromJsonString(Console.ConsoleServerFrame));
const decodeCommand = Schema.decodeUnknownOption(Schema.fromJsonString(Console.ConsoleClientFrame));
const textEncoder = new TextEncoder();

type Refusal = Extract<Console.ConsoleServerFrame, { readonly type: "error" }>["code"];

const MESSAGES: Readonly<Record<Refusal, string>> = {
  forbidden: `Sending to this console needs “${Permissions.permissionOf("console.send").label}”.`,
  not_attached: "The server is not running, so its console takes nothing.",
  write_failed: "The server's console did not take the command.",
  invalid_frame: `Send {"type":"command","line":"…"}, with one command per line.`,
  frame_too_large: `A message holds at most ${MAX_INBOUND_BYTES} bytes.`,
};

const refusal = (code: Refusal): Console.ConsoleServerFrame => ({
  type: "error",
  code,
  message: MESSAGES[code],
});

/**
 * Runs apart from the request's span, and in none of its own: a session stays open for hours, and
 * under one span everything it ever does would join one trace. What it does starts its own.
 */
export const serve = Effect.fnUntraced(function* (
  broker: ConsoleBroker["Service"],
  session: Session,
) {
  const writer = yield* session.socket.writer;
  const pull = yield* Socket.readerString(session.socket);
  const standing = yield* Ref.make(session.first);
  const lastSent = yield* Ref.make(0);
  const ended = yield* Ref.make<Ending | undefined>(undefined);
  // Serializes signal settlement and outbound frame writes so neither overtakes the other.
  const lock = yield* Lease.mutex(LockOrder.Locks.consoleSession);
  // Blocks inbound commands until replay finishes and the `ready` frame is sent.
  const readied = yield* Deferred.make<void>();

  const end = (ending: Ending) => Ref.update(ended, (first) => first ?? ending);

  const recheck = Effect.flatMap(session.restand, (fresh) =>
    Option.match(fresh, {
      onNone: () => end("revoked"),
      onSome: (next) => Ref.set(standing, next),
    }),
  );

  const onSignal = (signal: Signal): Effect.Effect<void> => {
    if (signal._tag === "overflow" || signal._tag === "reset") return end("overflow");
    if (signal._tag === "metrics" || signal._tag === "updating") return Effect.void;
    const { type } = signal.event;
    return type === "rights.changed" || type === "resource.deleted" ? recheck : Effect.void;
  };

  const settle = Effect.flatMap(Queue.clear(session.signals), (pending) =>
    Effect.forEach(pending, onSignal, { concurrency: 1, discard: true }),
  );

  const expired = Effect.zipWith(
    Ref.get(standing),
    Clock.currentTimeMillis,
    (current, now) => current.expiresAt !== null && current.expiresAt <= now,
  );

  const guard = Effect.gen(function* () {
    yield* settle;
    if (yield* expired) yield* end("expired");
    const ending = yield* Ref.get(ended);
    if (ending !== undefined) return yield* Stopped.make({ ending });
  });

  const send = (frame: Console.ConsoleServerFrame) =>
    lock.use(() =>
      guard.pipe(Effect.andThen(Effect.orDie(encodeFrame(frame))), Effect.flatMap(writer.write)),
    );

  const onLine = (line: Ring.ConsoleLine) =>
    Effect.flatMap(Ref.get(lastSent), (last) => {
      if (line.seq <= last) return Effect.void;
      const gap =
        line.seq > last + 1 ? send({ type: "gap", from: last + 1, to: line.seq - 1 }) : Effect.void;
      return gap.pipe(
        Effect.andThen(send({ type: "line", ...lineOf(line) })),
        Effect.andThen(Ref.set(lastSent, line.seq)),
      );
    });

  const replay = Effect.gen(function* () {
    const limit = session.after === undefined ? TAIL : REPLAY_LIMIT;
    const page = yield* Effect.orDie(readPage(broker, session.unitId, session.after, limit));
    const start = session.after ?? (page.lines[0]?.seq ?? page.lastSeq + 1) - 1;
    yield* Ref.set(lastSent, Math.min(start, page.lastSeq));
    yield* Effect.forEach(page.lines, onLine, { concurrency: 1, discard: true });
    const last = yield* Ref.get(lastSent);
    if (last < page.lastSeq) {
      yield* send({ type: "gap", from: last + 1, to: page.lastSeq });
      yield* Ref.set(lastSent, page.lastSeq);
    }
    yield* send({ type: "ready", latestSeq: yield* Ref.get(lastSent) });
    yield* Deferred.succeed(readied, undefined);
  });

  const output = replay.pipe(Effect.andThen(Loops.each(session.lines, onLine)));

  const watch = Queue.take(session.signals).pipe(
    Effect.flatMap((signal) => lock.use(() => Effect.andThen(onSignal(signal), settle))),
    Effect.andThen(Ref.get(ended)),
    Loops.repeat({ until: (ending) => ending !== undefined }),
    Effect.catchTags({ Done: () => Effect.never }),
  );

  const expiry = Effect.gen(function* () {
    for (;;) {
      const { expiresAt } = yield* Ref.get(standing);
      yield* untilExpiry(expiresAt);
      const fresh = yield* session.restand;
      const now = yield* Clock.currentTimeMillis;
      if (
        Option.isNone(fresh) ||
        (fresh.value.expiresAt !== null && fresh.value.expiresAt <= now)
      ) {
        return yield* end("expired");
      }
      yield* Ref.set(standing, fresh.value);
    }
  });

  const mayWrite = Effect.flatMap(session.sending, (fresh) =>
    Option.match(fresh, {
      onNone: () => Effect.as(end("revoked"), null),
      onSome: ({ file, ...next }) => Effect.as(Ref.set(standing, next), file),
    }),
  );

  /**
   * Settles queued signals, checks expiry, and re-verifies write permission under the session
   * lock so no in-flight revocation or expiry can slip past before writing to stdin.
   */
  const admit = lock.use(() => Effect.andThen(guard, mayWrite));

  // Each command a session sends starts its own trace: the session's lasts as long as it is open.
  const onCommand = Effect.fnUntraced(function* (text: string) {
    if (textEncoder.encode(text).byteLength > MAX_INBOUND_BYTES) {
      return yield* send(refusal("frame_too_large"));
    }
    const frame = decodeCommand(text);
    if (Option.isNone(frame)) return yield* send(refusal("invalid_frame"));
    if ((yield* mayWrite) === null) return yield* send(refusal("forbidden"));
    if ((yield* admit) === null) return yield* send(refusal("forbidden"));
    const { line } = frame.value;
    // Weighed again once the line's turn at stdin comes: its sender may lose the right while queued.
    const stillMay = Effect.filterOrFail(
      mayWrite,
      (filing) => filing !== null,
      () => Refused.make(),
    );
    const sendWrite = Effect.map(
      broker.write(session.unitId, line, stillMay),
      (seq): Console.ConsoleServerFrame => ({ type: "sent", seq }),
    );
    const sent = yield* sendWrite.pipe(
      Effect.catchTags({
        ConsoleNotAttached: () =>
          Effect.flatMap(broker.awaitAttached(session.unitId, ATTACH_WAIT_MS), (attached) => {
            if (!attached) return Effect.succeed(refusal("not_attached"));
            return Effect.flatMap(admit, (allowed) =>
              allowed === null ? Effect.succeed(refusal("forbidden")) : sendWrite,
            );
          }),
      }),
      Effect.catchTags({
        ConsoleNotAttached: () => Effect.succeed(refusal("not_attached")),
        ConsoleCommandTooLong: (error) =>
          Effect.succeed({ ...refusal("write_failed"), message: error.message }),
        ConsoleWriteFailed: () => Effect.succeed(refusal("write_failed")),
        Refused: () => Effect.succeed(refusal("forbidden")),
      }),
    );
    yield* send(sent);
  }, Spans.ownTrace("ConsoleSession.onCommand"));

  const commands = Effect.gen(function* () {
    yield* Deferred.await(readied);
    for (;;) {
      for (const text of yield* pull) yield* onCommand(text);
      if ((yield* Ref.get(ended)) !== undefined) return;
    }
  });

  // Check for signals or expiry that arrived during admission before reading from disk or sending frames.
  yield* lock
    .use(() => guard)
    .pipe(
      Effect.andThen(Effect.raceAllFirst([output, commands, watch, expiry])),
      Effect.catchTags({
        Stopped: () => Effect.void,
        SocketError: () => end("left"),
      }),
    );
  const ending = (yield* Ref.get(ended)) ?? "left";
  if (ending !== "left") yield* writer.write(CLOSES[ending]).pipe(Effect.ignore);
}, Spans.apart);
