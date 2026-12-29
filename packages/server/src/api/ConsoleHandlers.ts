import { Api, type Console, type Ids, type Principal } from "@alloco/contract";
import { ConsoleBroker } from "@alloco/runtime/console/ConsoleBroker.ts";
import type { ConsoleRingError } from "@alloco/runtime/console/ConsoleErrors.ts";
import type * as Ring from "@alloco/runtime/console/ConsoleRingBuffer.ts";
import type { MaskedText } from "@alloco/runtime/engine/Masking.ts";
import * as Arr from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { HttpApiBuilder } from "effect/http-api";

import { Authorizer } from "#access/Authorizer.ts";
import { ConsoleHistory } from "#units/ConsoleHistory.ts";
import { UnitExec } from "#units/UnitExec.ts";

import { by, engineGate } from "./HandlerContext.ts";

const DEFAULT_LIMIT = 200;

export const lineOf = (line: Ring.ConsoleLine): Console.ConsoleLine => ({
  seq: line.seq,
  at: DateTime.makeUnsafe(line.at),
  stream: line.stream,
  text: line.text,
});

export const readPage = (
  broker: ConsoleBroker["Service"],
  unitId: string,
  after: number | undefined,
  limit: number,
) =>
  after === undefined
    ? Effect.flatMap(broker.readAfter(unitId), (head) =>
        broker.readAfter(unitId, Math.max(0, head.lastSeq - limit), limit),
      )
    : broker.readAfter(unitId, after, limit);

/**
 * The newest `limit` lines before `before`, back to `after` when given: how a reader scrolls up.
 * Fewer than `limit` means nothing older is kept; `truncated` that lines past `after` were pruned.
 */
const readBefore = (
  broker: ConsoleBroker["Service"],
  unitId: string,
  before: number,
  after: number | undefined,
  limit: number,
): Effect.Effect<Ring.Page, ConsoleRingError> =>
  Effect.flatMap(broker.lastSeq(unitId), (newest) => {
    const firstSeq = (after ?? 0) + 1;
    const lastSeq = Math.min(before, newest + 1) - 1;
    if (lastSeq < firstSeq) return Effect.succeed({ lines: [], lastSeq: newest, truncated: false });
    return Effect.map(broker.readRange(unitId, { firstSeq, lastSeq }, limit), (tail) => ({
      lines: tail.lines,
      lastSeq: newest,
      // Pruned past `after`, in part or whole: a full page cannot tell, so says nothing.
      truncated:
        after !== undefined && (!tail.available || (tail.truncated && tail.lines.length < limit)),
    }));
  });

/**
 * Sends a line to a server's console and answers its `seq`. Decided without a commit: someone may
 * be stopping a server because the disk is full. Decided again once the line's turn at stdin
 * comes, as its sender may lose the right while queued.
 */
export const commandSender =
  (
    authorizer: Authorizer["Service"],
    broker: ConsoleBroker["Service"],
    sends: ConsoleHistory["Service"],
  ) =>
  (principal: Principal, unit: Ids.UnitId, line: string) => {
    const vouched = authorizer.authorize(principal, "console.write", { unit });
    const filing = Effect.map(vouched, (proof) => (echo: MaskedText) => sends.file(proof, echo));
    return Effect.andThen(vouched, broker.write(unit, line, filing));
  };

export const layer = HttpApiBuilder.group(
  Api,
  "console",
  Effect.fn("Console.handlers")(function* (handlers) {
    const authorizer = yield* Authorizer;
    const broker = yield* ConsoleBroker;
    const engine = yield* engineGate;
    const exec = yield* UnitExec;
    const sends = yield* ConsoleHistory;
    const send = commandSender(authorizer, broker, sends);

    return handlers.handleAll({
      sendConsoleCommand: by((who, { params, payload }) =>
        Effect.map(send(who, params.unitId, payload.command), (seq) => ({ seq })),
      ),
      readConsoleOutput: by(
        (who, { params: { unitId: unit }, query: { before, after, limit = DEFAULT_LIMIT } }) =>
          Effect.gen(function* () {
            yield* authorizer.read(who, (viewer) => viewer.require("console.read", { unit }));
            const page = yield* before === undefined
              ? readPage(broker, unit, after, limit)
              : readBefore(broker, unit, before, after, limit);
            return {
              lines: Arr.map(page.lines, lineOf),
              oldestSeq: page.lines[0]?.seq ?? null,
              latestSeq: page.lastSeq,
              truncated: page.truncated,
            };
          }),
      ),
      execInUnit: by((who, { params: { unitId: unit }, payload }) =>
        Effect.andThen(
          engine.admits(who, [{ action: "console.exec", targets: { unit } }]),
          exec.run(who, unit, payload),
        ),
      ),
    });
  }),
);
