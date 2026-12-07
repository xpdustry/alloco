import { Api, type Console } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { HttpApiBuilder } from "effect/http-api";

import { Authorizer } from "#access/Authorizer.ts";
import { ConsoleBroker } from "#console/ConsoleBroker.ts";
import type * as Ring from "#console/Ring.ts";

import { asCaller, approved } from "./Callers.ts";
import { concealed, problems, settled } from "./ProblemMap.ts";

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

export const layer = HttpApiBuilder.group(
  Api,
  "console",
  Effect.fn("Console.handlers")(function* (handlers) {
    const authorizer = yield* Authorizer;
    const broker = yield* ConsoleBroker;

    // Write to stdin only after authorization commits because stdin cannot be rolled back.
    const sendAfter = (unitId: string, command: string) => () =>
      Effect.map(broker.write(unitId, command), (seq): Console.ConsoleCommandSent => ({ seq }));

    return handlers
      .handle("sendConsoleCommand", ({ headers, params, payload }) =>
        asCaller((principal) =>
          settled(
            Effect.flatMap(
              authorizer.run(
                principal,
                "console.write",
                { unit: params.unitId },
                payload,
                () => Effect.succeed({ result: undefined }),
                approved(headers),
              ),
              sendAfter(params.unitId, payload.command),
            ),
          ).pipe(concealed(params.unitId)),
        ),
      )
      .handle("readConsoleOutput", ({ params, query }) =>
        asCaller((principal) =>
          problems(
            authorizer.read(principal, (viewer) =>
              viewer.require("console.read", { unit: params.unitId }),
            ),
          ).pipe(
            Effect.andThen(
              problems(readPage(broker, params.unitId, query.after, query.limit ?? DEFAULT_LIMIT)),
            ),
            Effect.map((page): Console.ConsoleOutput => ({
              lines: Arr.map(page.lines, lineOf),
              oldestSeq: page.lines[0]?.seq ?? null,
              latestSeq: page.lastSeq,
              truncated: page.truncated,
            })),
            concealed(params.unitId),
          ),
        ),
      );
  }),
);
