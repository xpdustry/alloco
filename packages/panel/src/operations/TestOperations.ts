import { Events, Ids, Runtime } from "@alloco/contract";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Subscription } from "effect/ui";

import { LiveEvents } from "../api/LiveEvents.ts";
import { TestNode } from "../api/TestNode.ts";

export const AT = DateTime.makeUnsafe("2026-12-01T12:00:00Z");

export const stepWith = (rest: Partial<Runtime.OperationStep> = {}): Runtime.OperationStep => ({
  index: 0,
  tag: "lifecycle.backup.copy",
  state: "running",
  attempts: 1,
  startedAt: AT,
  finishedAt: null,
  ...rest,
});

export const operationWith = (rest: Partial<Runtime.Operation> = {}): Runtime.Operation => ({
  id: Ids.OperationId.make("op_3rjwbb"),
  kind: "volume.backup",
  actor: "system",
  state: "running",
  scope: "project:prj_3rjwbb",
  error: null,
  problem: null,
  steps: [
    stepWith(),
    stepWith({ index: 1, tag: "lifecycle.backup.store", state: "waiting", startedAt: null }),
  ],
  outputCursor: null,
  createdAt: AT,
  finishedAt: null,
  ...rest,
});

export const doneOperation = operationWith({
  state: "done",
  finishedAt: AT,
  steps: [
    stepWith({ state: "done", finishedAt: DateTime.add(AT, { seconds: 4 }) }),
    stepWith({ index: 1, tag: "lifecycle.backup.store", state: "done", finishedAt: AT }),
  ],
});

export const json = <S extends Schema.Top & { readonly EncodingServices: never }>(
  schema: S,
  value: S["Type"],
) =>
  Schema.encodeEffect(Schema.fromJsonString(schema))(value).pipe(
    Effect.map((body) => ({ status: 200, body })),
    Effect.orDie,
  );

export const answerOperation = (operation: Runtime.Operation, seq = 1) =>
  Effect.flatMap(TestNode, ({ answer }) =>
    answer(
      `GET /v1/operations/${operation.id}`,
      json(Runtime.OperationSnapshot, { cursor: Events.formatCursor("boot", seq), operation }),
    ),
  );

/** `TestNode` can only publish unit changes, so the event stream itself is answered. */
export const answerEvents = Effect.fnUntraced(function* (
  wait: Effect.Effect<void>,
  event: Effect.Effect<string>,
) {
  const node = yield* TestNode;
  const sent = yield* Ref.make(false);
  yield* node.answer(
    "GET /v1/events",
    Effect.gen(function* () {
      if (yield* Ref.getAndSet(sent, true)) return yield* Effect.never;
      yield* wait;
      return { status: 200, body: `data: ${yield* event}\n\n` };
    }),
  );
});

export const followsEvents = Subscription.make(
  "live",
  Stream.unwrap(Effect.map(LiveEvents, ({ follow }) => follow)).pipe(Stream.drain),
);
