import { Api, type Console } from "@alloco/contract";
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

import * as EngineGate from "./EngineGate.ts";
import { asCaller, call } from "./HandlerContext.ts";
import { concealed, problems } from "./ProblemMap.ts";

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

export const layer = HttpApiBuilder.group(
  Api,
  "console",
  Effect.fn("Console.handlers")(function* (handlers) {
    const authorizer = yield* Authorizer;
    const broker = yield* ConsoleBroker;
    const gate = yield* EngineGate.make;
    const exec = yield* UnitExec;
    const sends = yield* ConsoleHistory;

    return handlers
      .handle("sendConsoleCommand", ({ params, payload }) =>
        call((principal) => {
          // Decided without a commit: someone may be stopping a server because the disk is full.
          const vouched = authorizer.vouch(principal, "console.write", { unit: params.unitId });
          // Weighed again once the line's turn at stdin comes: its sender may lose the right while queued.
          const stillMay = Effect.map(
            vouched,
            (proof) => (line: MaskedText) => sends.file(proof, line),
          );
          return Effect.andThen(
            vouched,
            Effect.map(
              broker.write(params.unitId, payload.command, stillMay),
              (seq): Console.ConsoleCommandSent => ({ seq }),
            ),
          );
        }).pipe(concealed(params.unitId)),
      )
      .handle("readConsoleOutput", ({ params, query }) =>
        call((principal) =>
          authorizer.read(principal, (viewer) =>
            viewer.require("console.read", { unit: params.unitId }),
          ),
        ).pipe(
          Effect.andThen(
            problems(
              query.before === undefined
                ? readPage(broker, params.unitId, query.after, query.limit ?? DEFAULT_LIMIT)
                : readBefore(
                    broker,
                    params.unitId,
                    query.before,
                    query.after,
                    query.limit ?? DEFAULT_LIMIT,
                  ),
            ),
          ),
          Effect.map((page): Console.ConsoleOutput => ({
            lines: Arr.map(page.lines, lineOf),
            oldestSeq: page.lines[0]?.seq ?? null,
            latestSeq: page.lastSeq,
            truncated: page.truncated,
          })),
          concealed(params.unitId),
        ),
      )
      .handle("execInUnit", ({ params, payload }) =>
        asCaller((principal) =>
          gate
            .gated(
              principal,
              [{ action: "console.exec", targets: { unit: params.unitId } }],
              exec.run(principal, params.unitId, payload),
            )
            .pipe(concealed(params.unitId)),
        ),
      );
  }),
);
