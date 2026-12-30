import { Events, type Ids } from "@alloco/contract";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { Sse } from "effect/encoding";
import { HttpClient } from "effect/http";
import * as Latch from "effect/Latch";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import { Reactivity } from "effect/reactivity";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Query } from "effect/ui";

import { attempt } from "../browser/keptDraft.ts";
import { PageBuild, reloadFor } from "../browser/pageBuild.ts";
import { notice, Notices } from "../ui/notices.ts";
import { isUnreachable, problemOf } from "../ui/problem.ts";
import { EVERYTHING, keysOf } from "./eventTopics.ts";
import { jittered } from "./jittered.ts";
import { ReadsInFlight } from "./ReadsInFlight.ts";
import { eyesOf, GetMe } from "./session.ts";

export const Liveness = Schema.Struct({
  state: Schema.Literals(["connecting", "live", "reconnecting", "updating", "offline"]),
  since: Schema.NullOr(Schema.Finite),
  /** The stream is cut but the node answers, so a read that fails has its own reason. */
  answers: Schema.optionalKey(Schema.Boolean),
});
export type Liveness = typeof Liveness.Type;

export const CONNECTING: Liveness = { state: "connecting", since: null };
const LIVE: Liveness = { state: "live", since: null };

/** The node sends a heartbeat every 15 seconds. */
const SILENCE = Duration.seconds(40);
const CONNECT = Duration.seconds(10);

/** Events come in bursts, and one read answers for all of them. */
const GATHER = Duration.millis(200);
/** While they keep coming, a screen reads again about once a second. */
const PAUSE = Duration.seconds(1);
/** After it, a read that never ends no longer holds up the others. */
const LONGEST_READ = Duration.seconds(10);

const FIRST_WAIT = Duration.seconds(1);
const LONGEST_WAIT = Duration.seconds(30);
const STEADY = Duration.seconds(15);

/** The updater's own budget. After it, the node is down rather than updating. */
const UPDATE_BUDGET = Duration.minutes(3);
const UPDATE_WAIT = Duration.seconds(1);
/** Once a stream stays open for this long after an update, the update is over. */
const UPDATE_SETTLED = Duration.seconds(30);
/** The page reloads in the middle of an update, when the new release has another panel. */
const ANNOUNCED = "alloco:updating";

const readAnnounced = attempt(() => {
  const at = Number(sessionStorage.getItem(ANNOUNCED) ?? Number.NaN);
  return Number.isFinite(at) ? at : null;
}, null);

const forgetAnnounced = attempt(() => sessionStorage.removeItem(ANNOUNCED), undefined);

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
    readonly readings: Stream.Stream<Reading>;
  }
>()("panel/LiveEvents") {
  static readonly layer = Layer.effect(
    LiveEvents,
    Effect.gen(function* () {
      const anyStatus = yield* HttpClient.HttpClient;
      const http = HttpClient.filterStatusOk(anyStatus);
      const cache = yield* Query.Cache;
      const { invalidate } = yield* Reactivity.Reactivity;
      const { landed, lost } = yield* ReadsInFlight;
      const changed = yield* Ref.make<ReadonlySet<string>>(new Set());
      const waiting = yield* Latch.make();
      yield* Effect.gen(function* () {
        yield* waiting.await;
        yield* Effect.sleep(GATHER);
        yield* landed.pipe(Effect.timeoutOption(LONGEST_READ));
        yield* waiting.close;
        yield* invalidate([...(yield* Ref.getAndSet(changed, new Set()))]);
        yield* Effect.sleep(PAUSE);
      }).pipe(Effect.forever, Effect.forkScoped);
      const readings = yield* PubSub.sliding<Reading>(1024);
      const notices = yield* Notices;
      const build = yield* Effect.flatMap(PageBuild, Ref.make);
      const cursor = yield* Ref.make<string | null>(null);
      const announced = yield* Effect.flatMap(readAnnounced, Ref.make);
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
        const me = yield* identify;
        const before = yield* Ref.getAndSet(eyes, eyesOf(me));
        if (before !== null && before !== eyesOf(me)) return yield* StreamReset.make();
        yield* Ref.set(cursor, me.cursor);
        yield* invalidate([EVERYTHING]);
        return yield* StreamReset.make();
      });

      const receive = Effect.fn("LiveEvents.receive")(function* (event: Events.Event) {
        if (event.type === "node.updating") {
          const now = yield* Clock.currentTimeMillis;
          yield* attempt(() => sessionStorage.setItem(ANNOUNCED, `${now}`), undefined);
          return yield* Ref.set(announced, now);
        }
        if (event.type === "reset") return yield* startOver(event.data.buildId);
        if (event.type === "unit.metrics")
          return yield* PubSub.publish(readings, { ...event.data, unitId: event.resourceId });
        const keys = keysOf(event);
        // What someone may see changed, so a read in flight is already wrong.
        if (keys.includes(EVERYTHING)) yield* invalidate(keys);
        else {
          yield* Ref.update(changed, (before) => new Set([...before, ...keys]));
          yield* waiting.open;
        }
        return yield* Ref.set(cursor, event.id);
      });

      const isGone = anyStatus.get("/api/live").pipe(
        Effect.timeout(CONNECT),
        Effect.map(({ status }) => isUnreachable(status)),
        Effect.orElseSucceed(() => true),
      );

      /** Ends when the node is gone, though a proxy may still hold its stream open. */
      const gone = lost.pipe(
        Stream.mapEffect(() => isGone),
        Stream.filter((unreachable) => unreachable),
        Stream.take(1),
        Stream.runDrain,
        Effect.andThen(StreamEnded.make()),
      );

      /** Forgets an update that a stream opened after it has outlived. Never ends the stream. */
      const outlive = Effect.gen(function* () {
        const began = yield* Ref.get(announced);
        if (began !== null) {
          yield* Effect.sleep(UPDATE_SETTLED);
          // Another update may have begun since.
          if ((yield* Ref.get(announced)) === began) {
            yield* forgetAnnounced;
            yield* Ref.set(announced, null);
          }
        }
        return yield* Effect.never;
      });

      type Opening = "initial" | "resume" | "reset";
      const connection = Effect.fn("LiveEvents.connection")(function* (
        tell: (state: Liveness) => Effect.Effect<unknown>,
        opening: Opening,
      ) {
        if (opening === "resume") yield* identify;
        else
          yield* GetMe.get({}).pipe(
            Effect.provideContext(viewer),
            Effect.flatMap((me) =>
              Effect.andThen(
                Ref.set(eyes, eyesOf(me)),
                Ref.update(cursor, (at) => at ?? me.cursor),
              ),
            ),
            Effect.ignore,
          );
        const after = yield* Ref.get(cursor);
        const response = yield* http
          .get("/api/events", { urlParams: { scope: "all", ...(after === null ? {} : { after }) } })
          .pipe(Effect.timeout(CONNECT));
        yield* Ref.set(cutAt, null);
        // The first cursor is that of /me, which every other read waits for, so the node replays what they missed.
        // It does not replay the loss of access while the stream was cut.
        if (opening === "resume" || after === null) yield* invalidate([EVERYTHING]);
        yield* tell(LIVE);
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
          Effect.raceFirst(gone),
          Effect.raceFirst(outlive),
        );
        return yield* StreamEnded.make();
      });

      const refused = (status: number) =>
        status === 401 ? cache.invalidate(GetMe) : invalidate([EVERYTHING]);

      const cut = Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const since = yield* Ref.updateAndGet(cutAt, (at) => at ?? now);
        if (yield* isOffline) return { state: "offline", since } as const;
        const at = yield* Ref.get(announced);
        return at !== null && now - at < Duration.toMillis(UPDATE_BUDGET)
          ? ({ state: "updating", since } as const)
          : ({ state: "reconnecting", since } as const);
      });

      /** How often in a row the node answered while its stream did not open. */
      const answered = yield* Ref.make(0);
      const sayCut = Effect.fnUntraced(function* (
        tell: (state: Liveness) => Effect.Effect<unknown>,
        attempt: number,
      ) {
        const now = yield* cut;
        const told = (count: number) => tell(count > 1 ? { ...now, answers: true } : now);
        const before = yield* Ref.get(answered);
        yield* told(before);
        // A node that just came back also answers once before its stream opens.
        const answers = attempt > 1 && now.state === "reconnecting" && !(yield* isGone);
        const times = answers ? before + 1 : 0;
        yield* Ref.set(answered, times);
        yield* told(times);
        return now;
      });

      const waitOf = ({ state }: Liveness, attempt: number) => {
        if (state === "offline") return Effect.succeed(LONGEST_WAIT);
        return state === "updating" ? Effect.succeed(UPDATE_WAIT) : jittered(waitBefore(attempt));
      };

      const follow = Effect.fn("LiveEvents.follow")(function* (
        tell: (state: Liveness) => Effect.Effect<unknown>,
      ) {
        let attempt = 0;
        let opening: Opening = "initial";
        let resets = 0;
        while (true) {
          const opened = yield* Clock.currentTimeMillis;
          // A reset has just asked who the stream is for.
          const error = yield* connection(tell, opening).pipe(
            Effect.raceFirst(Effect.andThen(mayBeDead, StreamEnded.make())),
            Effect.flip,
          );
          const lasted = (yield* Clock.currentTimeMillis) - opened;
          attempt = lasted >= Duration.toMillis(STEADY) ? 1 : attempt + 1;
          // The node answers a cursor it cannot replay with a reset, then ends the stream.
          resets = error._tag === "StreamReset" ? resets + 1 : 0;
          opening = resets === 0 ? "resume" : "reset";
          if (resets === 1 || (resets > 1 && attempt === 1)) continue;
          const now = yield* sayCut(tell, attempt);
          const { status } = problemOf(error);
          if (status === 401 || status === 403) {
            yield* refused(status);
            yield* Effect.sleep(LONGEST_WAIT);
          } else
            yield* waitOf(now, attempt).pipe(Effect.flatMap(Effect.sleep), Effect.race(backOnline));
        }
      });

      return LiveEvents.of({
        follow: Stream.callback((states) => follow((state) => Queue.offer(states, state))),
        readings: Stream.fromPubSub(readings),
      });
    }),
  );
}
