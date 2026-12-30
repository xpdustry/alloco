import { Console, Ids } from "@alloco/contract";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FiberHandle from "effect/FiberHandle";
import * as FiberMap from "effect/FiberMap";
import * as Layer from "effect/Layer";
import * as MutableRef from "effect/MutableRef";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { Socket } from "effect/socket";
import * as Stream from "effect/Stream";
import { Query } from "effect/ui";

import {
  type Closed,
  closedBy,
  ConsoleBuffer,
  cursorOf,
  disconnected,
  EMPTY,
  gapFailed,
  gapRead,
  gapTo,
  HISTORY,
  OLDER_PAGE,
  olderAsked,
  olderFailed,
  olderRead,
  received,
  reopened,
  restarted,
  tailKept,
} from "./consoleBuffer.ts";
import { ConsoleAsks } from "./ConsoleRequests.ts";
import { ServerClient } from "./ServerApi.ts";
import * as WebSocketConstructor from "./webSocketConstructor.ts";

const PACE = Duration.millis(50);
const GAP_PAGE = 1000;
/** WebSocket close code 1008 (policy violation): lost access or expired session; never reconnect. */
const CLOSED_BY_RIGHTS = 1008;

/** 1, 2, 4, 8 and 16 seconds, then every 30. */
const pauseAfter = (failures: number) =>
  Duration.seconds(Math.min(30, 2 ** Math.min(failures - 1, 5)));

const decodeFrame = Schema.decodeUnknownOption(Schema.fromJsonString(Console.ConsoleServerFrame));

const addressOf = (unitId: Ids.UnitId, after: number | undefined) => {
  const url = new URL(`/api/units/${unitId}/console`, globalThis.location.href);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  if (after !== undefined) url.searchParams.set("after", `${after}`);
  return url.href;
};

const follow = Effect.fnUntraced(function* (
  unitId: Ids.UnitId,
  shown: Queue.Enqueue<ConsoleBuffer>,
) {
  const client = yield* ServerClient;
  const asks = yield* ConsoleAsks;
  const buffer = MutableRef.make(EMPTY);
  const fills = yield* FiberMap.make<number>();
  const reading = yield* FiberHandle.make();
  let replayCursor: number | undefined = undefined;

  const change = (step: (held: ConsoleBuffer) => ConsoleBuffer) =>
    Effect.sync(() => {
      const next = MutableRef.updateAndGet(buffer, step);
      Queue.offerUnsafe(shown, next);
      return next;
    });

  const read = (query: { readonly after?: number; readonly before?: number }, limit: number) =>
    Effect.result(
      client.console.readConsoleOutput({ params: { unitId }, query: { ...query, limit } }),
    );

  const fill = Effect.fnUntraced(function* (to: number) {
    let failures = 0;
    for (;;) {
      const gap = gapTo(MutableRef.get(buffer), to);
      if (gap === undefined) return;
      const limit = Math.min(to - gap.from + 1, GAP_PAGE);
      const output = yield* read({ after: gap.from - 1 }, limit);
      if (Result.isSuccess(output)) {
        failures = 0;
        yield* change(gapRead(to, output.success));
      } else {
        failures += 1;
        yield* change(gapFailed(to));
        yield* Effect.sleep(pauseAfter(failures));
      }
    }
  });

  const readOlder = Effect.gen(function* () {
    if (MutableRef.get(buffer).closed !== null) return;
    const { lines, older } = yield* change(olderAsked);
    const before = lines[0]?.seq;
    if (older !== "loading" || before === undefined) return;
    const limit = Math.min(OLDER_PAGE, HISTORY.lines - lines.length);
    const output = yield* read({ before }, limit);
    if (MutableRef.get(buffer).closed !== null) return;
    yield* change(Result.isSuccess(output) ? olderRead(limit, output.success) : olderFailed);
  });

  const keepTail = Effect.andThen(
    FiberHandle.clear(reading),
    Effect.suspend(() =>
      MutableRef.get(buffer).closed !== null ? Effect.void : Effect.asVoid(change(tailKept)),
    ),
  );

  const asksFiber = yield* Stream.fromPubSub(asks).pipe(
    Stream.filter((ask) => ask.unitId === unitId),
    Stream.runForEach(({ ask }) =>
      ask === "tail"
        ? keepTail
        : Effect.asVoid(FiberHandle.run(reading, readOlder, { onlyIfMissing: true })),
    ),
    Effect.forkScoped,
  );

  /** Returns whether to go on listening. */
  const receive = Effect.fnUntraced(function* (
    after: number | undefined,
    firstBatch: boolean,
    frames: ReadonlyArray<Console.ConsoleServerFrame>,
  ) {
    const startsOver = frames.some(
      (frame) => frame.type === "ready" && after !== undefined && frame.latestSeq < after,
    );
    if (startsOver) {
      replayCursor = undefined;
      yield* FiberHandle.clear(reading);
      yield* change(restarted);
      return false;
    }
    const previousGaps = MutableRef.get(buffer).gaps;
    const next = yield* change((held) => received(frames)(firstBatch ? reopened(held) : held));
    if (frames.some((frame) => frame.type === "ready")) replayCursor = undefined;
    const activeGaps = new Set(next.gaps.map(({ to }) => to));
    for (const gap of previousGaps) {
      if (!activeGaps.has(gap.to)) yield* FiberMap.remove(fills, gap.to);
    }
    for (const frame of frames) {
      if (frame.type === "gap" && activeGaps.has(frame.to)) {
        yield* FiberMap.run(fills, frame.to, fill(frame.to));
      }
    }
    return true;
  });

  const listen = Effect.gen(function* () {
    yield* FiberMap.clear(fills);
    const held = MutableRef.get(buffer);
    const after = replayCursor ?? cursorOf(held);
    replayCursor = after;
    let firstBatch = true;
    const socket = yield* Socket.makeWebSocket(addressOf(unitId, after));
    const exit = yield* Socket.toStream(socket).pipe(
      Stream.decodeText,
      Stream.map((text) => Option.toArray(decodeFrame(text))),
      Stream.flattenIterable,
      Stream.groupedWithin(2048, PACE),
      Stream.runForEachWhile((frames) => {
        const isFirst = firstBatch;
        firstBatch = false;
        return receive(after, isFirst, frames);
      }),
      Effect.result,
    );
    if (
      Result.isFailure(exit) &&
      exit.failure.reason._tag === "SocketCloseError" &&
      exit.failure.reason.code === CLOSED_BY_RIGHTS
    ) {
      const reason: Closed =
        exit.failure.reason.closeReason === "expired" ? "expired" : "forbidden";
      replayCursor = undefined;
      yield* Fiber.interrupt(asksFiber);
      yield* FiberMap.clear(fills);
      yield* FiberHandle.clear(reading);
      yield* change(closedBy(reason));
      return false;
    }
    if (MutableRef.get(buffer).stream !== held.stream) return true;
    const { attempt } = yield* change(disconnected);
    yield* Effect.sleep(pauseAfter(attempt));
    return true;
  });

  while (yield* listen) {
    // Reconnects until the server refuses with close code 1008 or the stream scope closes.
  }
});

export class ConsoleFeed extends Query.StreamService<ConsoleFeed>()("panel/ConsoleFeed", {
  args: { unitId: Ids.UnitId },
  success: ConsoleBuffer,
  idleTimeToLive: "10 seconds",
}) {
  static readonly layer = ConsoleFeed.toLayer(
    Effect.map(
      Effect.context<Socket.WebSocketConstructor | ServerClient | ConsoleAsks>(),
      (context) =>
        ({ unitId }) =>
          Stream.callback<ConsoleBuffer>(
            (shown) => Effect.provideContext(follow(unitId, shown), context),
            { bufferSize: 1, strategy: "sliding" },
          ).pipe(Stream.changesWith((before, after) => before === after)),
    ),
  ).pipe(Layer.provide(WebSocketConstructor.layer), Layer.provide(ServerClient.layer));
}
