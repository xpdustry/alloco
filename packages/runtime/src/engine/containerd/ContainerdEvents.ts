import * as Crypto from "@alloco/core/crypto/Crypto.ts";
import * as Background from "@alloco/core/fibers/Background.ts";
import * as Bounded from "@alloco/core/fibers/Bounded.ts";
import * as Loops from "@alloco/core/fibers/Loops.ts";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";

import { EngineError, type EngineFailure, EngineOffline } from "../EngineErrors.ts";
import type { EngineEvent, EngineShape, EventFilters } from "../EngineTypes.ts";
import { carries, isOwnedEvent, type Labels } from "../Labels.ts";
import {
  type Envelope,
  Events,
  TaskEvent,
  TaskExit,
  type Timestamp,
} from "./ContainerdMessages.ts";
import * as Grpc from "./Grpc.ts";

const OPERATION = "events";
const PROBE_TOPIC = "/alloco/subscribed";
const ACTIONS: Readonly<Record<string, string>> = {
  "/containers/create": "create",
  "/containers/delete": "destroy",
  "/tasks/start": "start",
  "/tasks/exit": "die",
  "/tasks/oom": "oom",
  "/tasks/paused": "pause",
  "/tasks/resumed": "unpause",
};

/** Something alloco did or saw itself, which containerd has no event for. */
export interface LocalEvent {
  readonly id: string;
  readonly action: string;
  readonly attributes: Labels;
  readonly timeNano: bigint;
}

const nanosOf = (time: Timestamp | undefined) =>
  BigInt(time?.seconds ?? 0) * 1_000_000_000n + BigInt(time?.nanos ?? 0);

/** What `envelope` says of a container; `null` for anything else, as the end of a command in one. */
const readEnvelope = ({ topic, event, timestamp }: Envelope): LocalEvent | null => {
  const action = ACTIONS[topic];
  if (action === undefined) return null;
  const value = event?.value ?? new Uint8Array();
  if (action !== "die") {
    // Container events have the ID in the same field as task events.
    return Result.match(TaskEvent.decode(value), {
      onFailure: () => null,
      onSuccess: ({ container_id: id }) => ({
        id,
        action,
        attributes: {},
        timeNano: nanosOf(timestamp),
      }),
    });
  }
  return Result.match(TaskExit.decode(value), {
    onFailure: () => null,
    onSuccess: ({ id, container_id, exit_status, exited_at }) =>
      id === container_id
        ? {
            id,
            action,
            attributes: { exitCode: String(exit_status) },
            timeNano: nanosOf(exited_at),
          }
        : null,
  });
};

const passes = ({ type, event, labels }: EventFilters, found: EngineEvent) =>
  (type === undefined || type.some((each) => each === found.type)) &&
  (event === undefined || event.includes(found.action)) &&
  (labels === undefined || carries(found.attributes, labels));

export const make = (dependencies: {
  readonly connection: Grpc.Connection;
  readonly installation: string;
  readonly local: PubSub.PubSub<LocalEvent>;
  readonly describeAll: Effect.Effect<ReadonlyMap<string, Labels>, EngineFailure>;
  readonly describe: (id: string) => Effect.Effect<Labels, EngineFailure>;
}) => {
  const { connection, installation, local, describeAll, describe } = dependencies;

  /**
   * containerd answers a subscription only with its first event, so this publishes one until it
   * comes back: every event after that is seen.
   */
  const subscribe = Effect.gen(function* () {
    const probe = Crypto.randomHex(16);
    const ready = yield* Deferred.make<void, EngineFailure>();
    const queue = yield* Queue.unbounded<LocalEvent, EngineFailure | Cause.Done>();
    const filters = [`namespace==${Grpc.NAMESPACE}`];
    yield* connection.stream(Events.Subscribe, { filters }, { operation: OPERATION }).pipe(
      Loops.each((envelope) => {
        if (envelope.topic === PROBE_TOPIC) {
          return envelope.event?.type_url === probe
            ? Deferred.succeed(ready, undefined)
            : Effect.void;
        }
        const event = readEnvelope(envelope);
        return event === null ? Effect.void : Queue.offer(queue, event);
      }),
      Effect.onExit((exit) => {
        const cause: Cause.Cause<EngineFailure> = Exit.isFailure(exit)
          ? exit.cause
          : Cause.fail(EngineOffline.make({ operation: OPERATION, cause: "the stream ended" }));
        return Effect.andThen(Deferred.failCause(ready, cause), Queue.failCause(queue, cause));
      }),
      Effect.ignore,
      Background.forkScoped,
    );
    const heard = yield* PubSub.subscribe(local);
    yield* Stream.fromSubscription(heard).pipe(
      Loops.each((event) => Queue.offer(queue, event)),
      Background.forkScoped,
    );
    const publish = connection.call(
      Events.Publish,
      { topic: PROBE_TOPIC, event: { type_url: probe } },
      { operation: OPERATION },
    );
    yield* Effect.andThen(
      publish,
      Effect.timeoutOrElse(Deferred.await(ready), {
        duration: "200 millis",
        orElse: () => Effect.fail(EngineError.make({ operation: OPERATION, detail: "no answer" })),
      }),
    ).pipe(Bounded.retry({ times: 50, while: (error) => error._tag === "EngineError" }));
    return queue;
  });

  const events: EngineShape["events"] = Effect.fn("Engine.events")(function* (filters = {}) {
    const queue = yield* subscribe;
    const described = yield* describeAll;
    const known = new Map(described);
    const attributesOf = Effect.fnUntraced(function* ({ id, action }: LocalEvent) {
      const kept = known.get(id);
      if (action === "destroy") known.delete(id);
      if (kept !== undefined || action === "destroy") return kept ?? {};
      const found = yield* Effect.catchTags(describe(id), {
        EngineNotFound: () => Effect.succeed({}),
      });
      known.set(id, found);
      return found;
    });
    return Stream.fromQueue(queue).pipe(
      Stream.mapEffect((event) =>
        Effect.map(attributesOf(event), (attributes): EngineEvent => ({
          type: "container",
          action: event.action,
          id: event.id,
          attributes: { ...attributes, ...event.attributes },
          timeNano: event.timeNano,
        })),
      ),
      Stream.filter((event) => isOwnedEvent(installation, event) && passes(filters, event)),
    );
  });

  return { events };
};
