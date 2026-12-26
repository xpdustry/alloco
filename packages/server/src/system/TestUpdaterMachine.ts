import type * as Machine from "@alloco/core/machines/Machine.ts";
import * as TestWorld from "@alloco/core/machines/TestWorld.ts";
import { ContainerId } from "@alloco/runtime/engine/EngineTypes.ts";
import { ImageId } from "@alloco/runtime/engine/SelfObjects.ts";
import { assert } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import { isAccepted, mayBoot, settled, Updater } from "./UpdaterMachine.ts";

type State = Machine.State<typeof Updater>;
type Node = "old" | "candidate" | "previous";

export const initial: Machine.Initial<typeof Updater> = {
  updateId: "u1",
  from: {
    containerId: ContainerId.make("old-1"),
    name: "alloco",
    image: "alloco:1",
    imageId: ImageId.make(`sha256:${"a".repeat(64)}`),
    digest: null,
  },
  to: { image: "alloco:2", version: "2", digest: "sha256:two" },
  imageId: ImageId.make(`sha256:${"b".repeat(64)}`),
  settingsFile: "/data/launch.json",
  deadlineSeconds: 5,
  settleSeconds: 2,
  copySeconds: 5,
  engineSeconds: 5,
  startedAt: 0,
  until: 5000,
};

export interface Knobs {
  /**
   * The new version is ready at once or after a while, never says ready, or does not start. Or it
   * is restless: ready at one look and not at the next, so it never stays ready.
   */
  readonly candidate: "ready" | "slow" | "restless" | "never ready" | "broken";
  /** An updater that ended starts again at once, or after every deadline has passed. */
  readonly restart: "at once" | "late";
  /** A node reads the update's state as the driver gives it, or as the file shows it. */
  readonly reader: "durable" | "visible";
  /** A node may open the store when `mayBoot` lets it, or as soon as the update has ended. */
  readonly guard: "mayBoot" | "finished";
  /** The node takes changes once `settled` says so, or as soon as the new version was accepted. */
  readonly changes: "settled" | "accepted";
  /**
   * The watch of the settle period looks at the container at its end, or trusts its looks. Or it
   * watches for half the period, or takes a look without an answer for ready.
   */
  readonly watch: "inspects" | "trusts" | "hasty" | "deaf";
}

const started = { _tag: "Started" } as const;
/** For how many calls the engine stays away: one look a second, so longer than any deadline. */
const AWAY = 8;
/** How long a slow version takes to get ready: less than its deadline. */
const SLOW = 3000;

/** What the looks of one watch found. The world keeps it: the watch is what it judges. */
interface Watch {
  first: number | undefined;
  last: number;
  lost: number;
  unready: boolean;
  stayedUp: boolean;
}
const unwatched = (): Watch => ({
  first: undefined,
  last: 0,
  lost: 0,
  unready: false,
  stayedUp: false,
});

/**
 * The node's containers, the store and its copy. A node opens the store only if no other has it
 * and the update's state lets it. The handlers stand in for those of `Updater.ts`.
 */
export const world =
  ({ candidate, restart, reader, guard, changes, watch }: Knobs) =>
  ({ call, read, peek }: TestWorld.Adversary<typeof Updater>) =>
    Effect.sync((): TestWorld.World<typeof Updater, TestWorld.Lost, never> => {
      let up: Node | null = "old";
      let store: "original" | "changed" = "original";
      let copy = false;
      let restored = false;
      let taken = false;
      let away = 0;
      /** Which updater runs: another one after every crash. */
      let life = 1;
      /** The updater whose last look found the new version down or not ready. */
      let evidence: number | undefined;
      let unfair = false;
      let before: string | undefined;
      /** How often the new version came up, and since when it is up. */
      let boots = 0;
      let upSince: number | undefined;
      let sick = false;
      let clock = 0;
      let watching = unwatched();
      /** The watch that said the new version stayed ready. */
      let stayed: Watch | undefined;
      const made = new Set<Node>(["old"]);
      const seen = reader === "durable" ? read : Effect.sync(peek);
      const admits = (state: State | undefined, node: Node) => {
        if (state === undefined) return false;
        if (guard === "finished" && settled(state)) return true;
        const may = mayBoot(state);
        return (
          may === node || may === "any" || (may === "any but the candidate" && node !== "candidate")
        );
      };
      const down = () => {
        if (up === "candidate") upSince = undefined;
        up = null;
      };
      const boot = (node: Node) =>
        Effect.map(seen, (state) => {
          if (!made.has(node) || up !== null || !admits(state, node)) return;
          if (node === "candidate") store = "changed";
          if (node === "candidate" && candidate === "broken") return;
          up = node;
          if (node !== "candidate") return;
          boots += 1;
          upSince = clock;
        });
      /** A call to the engine, which does not answer while it is away. */
      const engine = <A>(name: string, apply: Effect.Effect<A>) =>
        call(
          name,
          Effect.flatMap(Clock.currentTimeMillis, (at) => {
            clock = at;
            if (away === 0) return apply;
            away -= 1;
            return Effect.fail(TestWorld.Lost.make({ call: name }));
          }),
        );
      const stop = (node: Node) =>
        Effect.sync(() => {
          if (up === node) down();
        });
      /** The new container takes the name of the old node, which is gone then. */
      const make = (node: Node) =>
        Effect.andThen(
          Effect.sync(() => {
            made.delete("old");
            made.add(node);
          }),
          boot(node),
        );
      let looks = 0;
      const answersReady = () => {
        looks += 1;
        if (candidate === "never ready" || sick) return false;
        if (candidate === "restless") return looks % 2 === 1;
        return candidate !== "slow" || (upSince !== undefined && clock - upSince >= SLOW);
      };
      const looked = (node: Node) =>
        Effect.sync(() => {
          if (up !== node) {
            if (node === "candidate") evidence = life;
            return { _tag: "Gone", seen: "exited" } as const;
          }
          if (node !== "candidate") return { _tag: "Ready" } as const;
          if (!answersReady()) {
            evidence = life;
            return { _tag: "NotReady", seen: "it is migrating" } as const;
          }
          evidence = undefined;
          return { _tag: "Ready" } as const;
        });
      /** One look. What it gave the one who looked is noted here, outside of what looks. */
      const probe = (node: Node) =>
        engine(`${node}.probe`, looked(node)).pipe(
          Effect.tap(({ _tag }) =>
            Effect.sync(() => {
              if (node !== "candidate") return;
              if (_tag !== "Ready") watching.unready = true;
              else watching.first ??= clock;
              watching.last = clock;
            }),
          ),
          Effect.tapError(() => Effect.sync(() => void (watching.lost += 1))),
        );
      /**
       * A look every second from the start of the settle period to its end, then one at the
       * container itself: a version that fell and came up again between two looks was not ready.
       */
      const watched = Effect.fnUntraced(function* (seconds: number) {
        const booted = boots;
        for (let second = 0; ; second++) {
          const found = yield* watch === "deaf"
            ? Effect.orElseSucceed(probe("candidate"), () => ({ _tag: "Ready" }) as const)
            : probe("candidate");
          if (found._tag !== "Ready") return found;
          if (second >= seconds) break;
          yield* TestClock.adjust("1 second");
        }
        const restarts = yield* engine(
          "candidate.inspect",
          Effect.sync(() => {
            const { first } = watching;
            watching.stayedUp = upSince !== undefined && first !== undefined && upSince <= first;
            return up === "candidate" ? boots - booted : -1;
          }),
        );
        if (restarts === 0 || watch === "trusts") return { _tag: "Stayed" } as const;
        evidence = life;
        return { _tag: "Gone", seen: "it restarted" } as const;
      });
      /** What was wrong with the watch that said the new version stayed ready. */
      const accepted = (seconds: number) => {
        if (stayed === undefined) return "accepted a version that no watch said had stayed ready";
        if (stayed.lost > 0) return "accepted a version after a look of its watch got no answer";
        if (stayed.unready) return "accepted a version that a look of its watch found not ready";
        if (stayed.first === undefined || stayed.last - stayed.first < seconds * 1000) {
          return "accepted a version that was not watched for the settle period";
        }
        return stayed.stayedUp
          ? undefined
          : "accepted a version that was not up all through its watch";
      };
      /** A rollback of a version that runs needs a look of the updater that rolls back. */
      const judge = (state: State | undefined) => {
        const now = state?._tag;
        if (now === "RollingBack" && before !== now && up === "candidate" && evidence !== life) {
          unfair = true;
        }
        before = now;
      };
      const copyStore = Effect.sync(() => void (copy = true));
      const restoreStore = Effect.sync(() => {
        assert.isTrue(copy, "restores from copies that were made");
        store = "original";
        restored = true;
      });
      return {
        initial,
        work: {
          HandingOver: () =>
            engine("old.stop", stop("old")).pipe(
              Effect.andThen(call("store.copy", copyStore)),
              Effect.as({ _tag: "Copied", backup: { database: "d", settings: "s" } } as const),
            ),
          Starting: () => Effect.as(engine("candidate.start", make("candidate")), started),
          Awaiting: () => probe("candidate"),
          Judging: () => probe("candidate"),
          Settling: (state) =>
            Effect.suspend(() => {
              watching = unwatched();
              return watched(watch === "hasty" ? state.settleSeconds / 2 : state.settleSeconds);
            }).pipe(
              Effect.tap(({ _tag }) =>
                Effect.sync(() => {
                  if (_tag === "Stayed") stayed = watching;
                }),
              ),
            ),
          Accepted: () => Effect.succeed({ _tag: "Recorded" } as const),
          Returned: () => Effect.succeed({ _tag: "Recorded" } as const),
          Clearing: () =>
            engine("candidate.keep", Effect.void).pipe(
              Effect.andThen(
                call(
                  "copy.drop",
                  Effect.sync(() => void (copy = false)),
                ),
              ),
              Effect.as({ _tag: "Dropped" } as const),
            ),
          RollingBack: (state) =>
            engine("candidate.stop", stop("candidate")).pipe(
              Effect.andThen(engine("old.stop", stop("old"))),
              Effect.andThen(
                state.backup === null ? Effect.void : call("store.restore", restoreStore),
              ),
              Effect.as({ _tag: "Restored" } as const),
            ),
          // The failed version may still be there: nothing proves that its removal landed.
          AwaitingPrevious: () => Effect.as(engine("previous.start", make("previous")), started),
          CheckingPrevious: () => probe("previous"),
        },
        chaos: {
          "the engine starts the new version again": boot("candidate"),
          "the engine starts the old node again": boot("old"),
          "the node that runs dies": Effect.sync(down),
          "the new version stops answering ready": Effect.sync(() => void (sick = true)),
          "the engine goes away for a while": Effect.sync(() => void (away = AWAY)),
          "the new version takes changes": Effect.map(seen, (state) => {
            if (up !== "candidate" || state === undefined) return;
            const may = changes === "settled" ? settled(state) : isAccepted(state);
            if (may) taken = true;
          }),
        },
        // An updater that starts resumes the update, and a person may do so at any time.
        signals: [{ _tag: "Resume" }],
        crashed: Effect.suspend(() => {
          judge(peek());
          life += 1;
          return restart === "late" ? TestClock.adjust("1 minute") : Effect.void;
        }),
        powerCut: Effect.sync(down),
        nudge: (state) =>
          state._tag === "Stuck" || state._tag === "Paused" ? { _tag: "Resume" } : undefined,
        check: (state) => {
          judge(state);
          if (up === "previous" && store !== "original") {
            return "the previous version runs on a changed store";
          }
          if (up === "old" && store !== "original") return "the old node runs on a changed store";
          if (restored && up === "candidate") return "the failed version opened the restored store";
          if (taken && "failure" in state) return "a rollback takes back changes the node took";
          if (taken && copy) return "the node took changes while a copy could still replace them";
          if (unfair) return "a version that runs is rolled back without a look of this updater";
          if (state._tag === "Clearing") {
            const wrong = accepted(state.settleSeconds);
            if (wrong !== undefined) return wrong;
          }
          if (state._tag === "Done" && restored) return "done after the store was restored";
          if (state._tag === "RolledBack" && store !== "original") {
            return "rolled back onto a changed store";
          }
          return undefined;
        },
        settled: (state) => {
          if (!settled(state)) return `ended in ${state._tag}`;
          const expected = candidate === "ready" || candidate === "slow" ? undefined : "RolledBack";
          return expected === undefined || state._tag === expected
            ? undefined
            : `a version that is ${candidate} ended in ${state._tag}`;
        },
      };
    });

/** Only one updater runs: it holds its lock. */
export const explore = (
  knobs: Knobs,
  faults: number,
  part?: { readonly index: number; readonly of: number },
) =>
  TestWorld.explore(Updater, {
    world: world(knobs),
    faults,
    exclusive: "the updater holds its lock",
    maxSteps: 400,
    ...(part === undefined ? {} : { part }),
  });

export const sound: Knobs = {
  candidate: "ready",
  restart: "at once",
  reader: "durable",
  guard: "mayBoot",
  changes: "settled",
  watch: "inspects",
};
