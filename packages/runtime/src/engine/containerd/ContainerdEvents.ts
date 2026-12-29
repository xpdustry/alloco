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
import { type EngineEvent, type EngineShape, passes } from "../EngineTypes.ts";
import { isOwned, type Labels } from "../Labels.ts";
import * as Api from "./ContainerdMessages.ts";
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

/** Something that happened to a container, seen by containerd or by alloco itself. */
export type Seen = Omit<EngineEvent, "type">;

const nanosOf = (time: Api.Timestamp | undefined) =>
  BigInt(time?.seconds ?? 0) * 1_000_000_000n + BigInt(time?.nanos ?? 0);

/** What `envelope` says of a container; `null` for anything else, as the end of a command in one. */
const readEnvelope = ({ topic, event, timestamp }: Api.Envelope): Seen | null => {
  const action = ACTIONS[topic];
  const value = event?.value ?? new Uint8Array();
  const id = Result.getOrNull(Api.ContainerEvent.decode(value))?.container_id;
  if (action === undefined || id === undefined) return null;
  if (action !== "die") return { id, action, attributes: {}, timeNano: nanosOf(timestamp) };
  const exit = Result.getOrNull(Api.TaskExit.decode(value));
  if (exit?.id !== id) return null;
  const attributes = { exitCode: String(exit.exit_status) };
  return { id, action, attributes, timeNano: nanosOf(exit.exited_at) };
};

export const make = (dependencies: {
  readonly connection: Grpc.Connection;
  readonly installation: string;
  /** What containerd has no event for. */
  readonly local: PubSub.PubSub<Seen>;
  readonly describeAll: Effect.Effect<Map<string, Labels>, EngineFailure>;
  readonly describe: (id: string) => Effect.Effect<Labels, EngineFailure>;
}): EngineShape["events"] => {
  const { connection, installation, local, describeAll, describe } = dependencies;

  /**
   * containerd answers a subscription only with its first event, so this publishes one until it
   * comes back: every event after that is seen.
   */
  const subscribe = Effect.gen(function* () {
    const probe = Crypto.randomHex(16);
    const ready = yield* Deferred.make<void, EngineFailure>();
    const queue = yield* Queue.unbounded<Seen, EngineFailure | Cause.Done>();
    const filters = [`namespace==${Grpc.NAMESPACE}`];
    yield* connection.stream(Api.Events.Subscribe, { filters }, { operation: OPERATION }).pipe(
      Loops.each((envelope) => {
        if (envelope.event?.type_url === probe) return Deferred.succeed(ready, undefined);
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
      Api.Events.Publish,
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

  return Effect.fn("Engine.events")(function* (filters = {}) {
    const queue = yield* subscribe;
    const known = yield* describeAll;
    const attributesOf = Effect.fnUntraced(function* ({ id, action }: Seen) {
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
          ...event,
          type: "container",
          attributes: { ...attributes, ...event.attributes },
        })),
      ),
      Stream.filter(
        (event) => isOwned("container", installation, event.attributes) && passes(filters, event),
      ),
    );
  });
};
