import type * as Machine from "@alloco/core/machines/Machine.ts";
import * as TestWorld from "@alloco/core/machines/TestWorld.ts";
import { ContainerId } from "@alloco/runtime/engine/EngineTypes.ts";
import { ImageId } from "@alloco/runtime/engine/SelfObjects.ts";
import { assert } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import { mayBoot, settled, Updater } from "./UpdaterMachine.ts";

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

/** What the table check tries besides what it draws: a look that found the new version not ready. */
export const events = [{ _tag: "candidate.NotReady", seen: "starting", at: 0 }];

export interface Knobs {
  /** The new version gets ready, starts and never says ready, or does not start. */
  readonly candidate: "ready" | "never ready" | "broken";
  /** A node reads the update's state as the driver gives it, or as the file shows it. */
  readonly reader: "durable" | "visible";
  /** A node may open the store when `mayBoot` lets it, or as soon as the update has ended. */
  readonly guard: "mayBoot" | "finished";
  /** The node takes changes once `settled` says so, or as soon as the new version was accepted. */
  readonly changes: "settled" | "accepted";
  /** The watch of the settle period looks at the container at its end, or trusts its looks. */
  readonly watch: "inspects" | "trusts";
}

const started = { _tag: "Started" } as const;
/** For how many calls the engine stays away: one look a second, so longer than any deadline. */
const AWAY = 8;

/**
 * The node's containers, the store and its copy. A node opens the store only if no other has it
 * and the update's state lets it. The handlers stand in for those of `Updater.ts`.
 */
export const world =
  ({ candidate, reader, guard, changes, watch }: Knobs) =>
  ({ call, read, peek }: TestWorld.Adversary<typeof Updater>) =>
    Effect.sync((): TestWorld.World<typeof Updater, TestWorld.Lost, never> => {
      let up: Node | null = "old";
      let store: "original" | "changed" = "original";
      let copy = false;
      let restored = false;
      let taken = false;
      let away = 0;
      /** A look found the new version down or not ready: a rollback has something to go on. */
      let evidence = false;
      /** How often the new version came up, and since when it is up. */
      let boots = 0;
      let upSince: number | undefined;
      let clock = 0;
      /** Whether the new version was up all through the last watch that said so. */
      let watchedUp = true;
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
      const looked = (node: Node) =>
        Effect.sync(() => {
          if (up !== node) {
            if (node === "candidate") evidence = true;
            return { _tag: "Gone", seen: "exited" } as const;
          }
          if (node === "candidate" && candidate === "never ready") {
            evidence = true;
            return { _tag: "NotReady", seen: "it is migrating" } as const;
          }
          return { _tag: "Ready" } as const;
        });
      const probe = (node: Node) => engine(`${node}.probe`, looked(node));
      /** A look every second for the settle period, then one at the container itself. */
      const watched = Effect.fnUntraced(function* (seconds: number) {
        const before = boots;
        for (let second = 0; second < seconds; second++) {
          const found = yield* probe("candidate");
          if (found._tag !== "Ready") return found;
          yield* TestClock.adjust("1 second");
        }
        const restarts = yield* engine(
          "candidate.inspect",
          Effect.sync(() => (up === "candidate" ? boots - before : -1)),
        );
        if (restarts === 0 || watch === "trusts") {
          watchedUp = upSince !== undefined && clock - upSince >= seconds * 1000;
          return { _tag: "Stayed" } as const;
        }
        evidence = true;
        return { _tag: "Gone", seen: "it restarted" } as const;
      });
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
          Settling: (state) => watched(state.settleSeconds),
          Accepted: () =>
            Effect.as(engine("candidate.keep", Effect.void), { _tag: "Kept" } as const),
          Clearing: () =>
            Effect.as(
              call(
                "copy.drop",
                Effect.sync(() => void (copy = false)),
              ),
              { _tag: "Dropped" } as const,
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
          "the engine goes away for a while": Effect.sync(() => void (away = AWAY)),
          "the new version takes changes": Effect.map(seen, (state) => {
            if (up !== "candidate" || state === undefined) return;
            const may = changes === "settled" ? settled(state) : state._tag === "Accepted";
            if (may) taken = true;
          }),
        },
        powerCut: Effect.sync(down),
        nudge: (state) =>
          state._tag === "Stuck" || state._tag === "Paused" ? { _tag: "Resume" } : undefined,
        check: (state) => {
          if (up === "previous" && store !== "original") {
            return "the previous version runs on a changed store";
          }
          if (up === "old" && store !== "original") return "the old node runs on a changed store";
          if (restored && up === "candidate") return "the failed version opened the restored store";
          if (taken && "failure" in state) return "a rollback takes back changes the node took";
          if (taken && copy) return "the node took changes while a copy could still replace them";
          if (state._tag === "RollingBack" && up === "candidate" && !evidence) {
            return "a version that runs is rolled back for want of an answer";
          }
          if (state._tag === "Accepted" && !watchedUp) {
            return "accepted a version that was not up for the settle period";
          }
          if (state._tag === "Done" && restored) return "done after the store was restored";
          if (state._tag === "RolledBack" && store !== "original") {
            return "rolled back onto a changed store";
          }
          return undefined;
        },
        settled: (state) => {
          if (!settled(state)) return `ended in ${state._tag}`;
          const expected = candidate === "ready" ? undefined : "RolledBack";
          return expected === undefined || state._tag === expected
            ? undefined
            : `a version that is ${candidate} ended in ${state._tag}`;
        },
      };
    });

/** Only one updater runs: it holds its lock. */
export const explore = (knobs: Knobs, faults: number) =>
  TestWorld.explore(Updater, {
    world: world(knobs),
    faults,
    exclusive: "the updater holds its lock",
    maxSteps: 400,
  });

export const sound: Knobs = {
  candidate: "ready",
  reader: "durable",
  guard: "mayBoot",
  changes: "settled",
  watch: "inspects",
};
