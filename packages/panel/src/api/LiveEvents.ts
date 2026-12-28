import { Events, type Ids } from "@alloco/contract";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { Sse } from "effect/encoding";
import * as FiberSet from "effect/FiberSet";
import { HttpClient } from "effect/http";
import * as Latch from "effect/Latch";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Query } from "effect/ui";

import { PageBuild, reloadFor } from "../browser/pageBuild.ts";
import { notice, Notices } from "../ui/notices.ts";
import { problemOf } from "../ui/problem.ts";
import { changeOf, FleetTag } from "./changes.ts";
import { CursorSync } from "./CursorSync.ts";
import { jittered } from "./jittered.ts";
import { eyesOf, GetMe } from "./session.ts";
import { SessionClient } from "./SessionApi.ts";

export const Liveness = Schema.Struct({
  state: Schema.Literals(["connecting", "live", "reconnecting", "updating", "offline"]),
  since: Schema.NullOr(Schema.Finite),
});
export type Liveness = typeof Liveness.Type;

export const CONNECTING: Liveness = { state: "connecting", since: null };
const LIVE: Liveness = { state: "live", since: null };

/** The node sends a heartbeat every 15 seconds. */
const SILENCE = Duration.seconds(40);
const CONNECT = Duration.seconds(10);

const FIRST_WAIT = Duration.seconds(1);
const LONGEST_WAIT = Duration.seconds(30);
const STEADY = Duration.seconds(15);

/** The updater's own budget. After it, the node is down rather than updating. */
const UPDATE_BUDGET = Duration.minutes(3);
const UPDATE_WAIT = Duration.seconds(1);

const STALE = notice(
  "info",
  "This page is from before the update",
  "Reload it. If this message comes back, a cache in front of the node still sends the old page.",
);

const isOffline = Effect.sync(() => globalThis.navigator.onLine === false);

const backOnline = Effect.callback<void>((resume) => {
  const onOnline = () => resume(Effect.void);
  globalThis.addEventListener("online", onOnline, { once: true });
  return Effect.sync(() => globalThis.removeEventListener("online", onOnline));
});

/** A connection from before the network went or came back, or from a page kept for Back, may be dead without saying so. */
const mayBeDead = Effect.callback<void>((resume) => {
  const listening = new AbortController();
  for (const change of ["online", "offline"])
    globalThis.addEventListener(change, () => resume(Effect.void), listening);
  globalThis.addEventListener(
    "pageshow",
    ({ persisted }) => {
      if (persisted) resume(Effect.void);
    },
    listening,
  );
  return Effect.sync(() => listening.abort());
});

const waitBefore = (attempt: number) =>
  Duration.min(Duration.times(FIRST_WAIT, 2 ** (attempt - 1)), LONGEST_WAIT);

export type Reading = (typeof Events.UnitMetricsEvent.Type)["data"] & {
  readonly unitId: Ids.UnitId;
};

// A newer node may send an event type that this panel does not know.
const decodeEvent = Schema.decodeUnknownOption(Schema.fromJsonString(Events.Event));

class StreamEnded extends Schema.TaggedError<StreamEnded>()("StreamEnded", {}) {}

class StreamReset extends Schema.TaggedError<StreamReset>()("StreamReset", {}) {}

export class LiveEvents extends Context.Service<
  LiveEvents,
  {
    readonly follow: Stream.Stream<Liveness>;
    readonly fleetReads: FiberSet.FiberSet;
    readonly readings: Stream.Stream<Reading>;
  }
>()("panel/LiveEvents") {
  static readonly layer = Layer.effect(
    LiveEvents,
    Effect.gen(function* () {
      const http = yield* Effect.map(HttpClient.HttpClient, HttpClient.filterStatusOk);
      const client = yield* SessionClient;
      const cache = yield* Query.Cache;
      const sync = yield* CursorSync;
      // Effect UI restarts in-flight queries on invalidation. Let the current snapshot land
      // before refreshing it once for all the events that arrived during the read.
      const fleetReads = yield* FiberSet.make();
      const refreshFleet = yield* Latch.make();
      yield* Effect.gen(function* () {
        yield* refreshFleet.await;
        yield* Effect.sleep("200 millis");
        yield* FiberSet.awaitEmpty(fleetReads);
        yield* refreshFleet.close;
        yield* cache.invalidate(FleetTag);
      }).pipe(Effect.forever, Effect.forkScoped);
      const readings = yield* PubSub.sliding<Reading>(1024);
      const notices = yield* Notices;
      const build = yield* Effect.flatMap(PageBuild, Ref.make);
      const cursor = yield* Ref.make<string | null>(null);
      const announced = yield* Ref.make<number | null>(null);
      const cutAt = yield* Ref.make<number | null>(null);

      const viewer = yield* Effect.context<GetMe | Query.Cache>();
      const eyes = yield* Ref.make<string | null>(null);
      const identify = cache
        .invalidate(GetMe)
        .pipe(
          Effect.andThen(GetMe.get({})),
          Effect.timeout(CONNECT),
          Effect.provideContext(viewer),
        );

      const startOver = Effect.fn("LiveEvents.startOver")(function* (buildId: string) {
        const loaded = yield* Ref.getAndSet(build, buildId);
        if (loaded !== null && loaded !== buildId && !(yield* reloadFor(buildId)))
          yield* notices.post({ ...STALE, toast: { ...STALE.toast, timeout: 0 } });
        const me = yield* client.auth.me();
        const before = yield* Ref.getAndSet(eyes, eyesOf(me));
        if (before !== null && before !== eyesOf(me)) {
          yield* cache.invalidate(GetMe);
          return yield* StreamReset.make();
        }
        yield* sync.reopen(me.cursor);
        yield* Ref.set(cursor, me.cursor);
        return yield* StreamReset.make();
      });

      const receive = Effect.fn("LiveEvents.receive")(function* (event: Events.Event) {
        if (event.type === "node.updating") {
          const now = yield* Clock.currentTimeMillis;
          return yield* Ref.set(announced, now);
        }
        if (event.type === "reset") return yield* startOver(event.data.buildId);
        if (event.type === "unit.metrics")
          return yield* PubSub.publish(readings, { ...event.data, unitId: event.resourceId });
        const change = changeOf(event);
        if (change.topic === "everything" || change.topic === "access")
          yield* cache.invalidate(FleetTag);
        else if (
          change.topic === "project" ||
          change.topic === "unit" ||
          change.topic === "recipe" ||
          change.topic === "organisation" ||
          (change.topic === "operation" && event.scope.startsWith("unit:"))
        )
          yield* refreshFleet.open;
        yield* sync.advance(event.id, change);
        return yield* Ref.set(cursor, event.id);
      });

      const connection = Effect.fn("LiveEvents.connection")(function* (
        tell: (state: Liveness) => Effect.Effect<unknown>,
        again: boolean,
      ) {
        if (again) yield* identify;
        else
          yield* GetMe.get({}).pipe(
            Effect.provideContext(viewer),
            Effect.flatMap((me) => Ref.set(eyes, eyesOf(me))),
            Effect.ignore,
          );
        const after = (yield* Ref.get(cursor)) ?? (yield* sync.oldest);
        const response = yield* http
          .get("/v1/events", { urlParams: { scope: "all", ...(after === null ? {} : { after }) } })
          .pipe(Effect.timeout(CONNECT));
        yield* Ref.set(announced, null);
        yield* Ref.set(cutAt, null);
        // The first read may have finished before the stream subscribed, including after a reset.
        yield* cache.invalidate(FleetTag);
        yield* tell(LIVE);
        yield* sync.retryUnread;
        yield* response.stream.pipe(
          Stream.timeoutOrElse({
            duration: SILENCE,
            orElse: () => Stream.fail(StreamEnded.make()),
          }),
          Stream.decodeText,
          Stream.pipeThroughChannel(Sse.decode()),
          Stream.map(({ data }) => Option.toArray(decodeEvent(data))),
          Stream.flattenIterable,
          Stream.runForEach((event) => receive(event)),
        );
        return yield* StreamEnded.make();
      });

      const refused = (status: number) =>
        status === 401
          ? cache.invalidate(GetMe)
          : Effect.andThen(sync.retryAll, cache.invalidate(FleetTag));

      const cut = Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const since = yield* Ref.updateAndGet(cutAt, (at) => at ?? now);
        if (yield* isOffline) return { state: "offline", since } as const;
        const at = yield* Ref.get(announced);
        return at !== null && now - at < Duration.toMillis(UPDATE_BUDGET)
          ? ({ state: "updating", since } as const)
          : ({ state: "reconnecting", since } as const);
      });

      const follow = Effect.fn("LiveEvents.follow")(function* (
        tell: (state: Liveness) => Effect.Effect<unknown>,
      ) {
        let attempt = 0;
        let first = true;
        let resets = 0;
        while (true) {
          const opened = yield* Clock.currentTimeMillis;
          // A reset has just asked who the stream is for.
          const error = yield* connection(tell, !first && resets === 0).pipe(
            Effect.raceFirst(Effect.andThen(mayBeDead, StreamEnded.make())),
            Effect.flip,
          );
          const lasted = (yield* Clock.currentTimeMillis) - opened;
          attempt = lasted >= Duration.toMillis(STEADY) ? 1 : attempt + 1;
          // The node answers a cursor it cannot replay with a reset, then ends the stream.
          first = false;
          resets = error._tag === "StreamReset" ? resets + 1 : 0;
          if (resets === 1 || (resets > 1 && attempt === 1)) continue;
          const now = yield* cut;
          yield* tell(now);
          const { status } = problemOf(error);
          if (status === 401 || status === 403) {
            yield* refused(status);
            yield* Effect.sleep(LONGEST_WAIT);
          } else
            yield* Effect.race(
              Effect.sleep(
                now.state === "offline"
                  ? LONGEST_WAIT
                  : now.state === "updating"
                    ? UPDATE_WAIT
                    : yield* jittered(waitBefore(attempt)),
              ),
              backOnline,
            );
        }
      });

      return LiveEvents.of({
        follow: Stream.callback((states) => follow((state) => Queue.offer(states, state))),
        fleetReads,
        readings: Stream.fromPubSub(readings),
      });
    }),
  );
}
