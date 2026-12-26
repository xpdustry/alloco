import type * as Machine from "@alloco/core/machines/Machine.ts";
import * as TestWorld from "@alloco/core/machines/TestWorld.ts";
import { ContainerId } from "@alloco/runtime/engine/EngineTypes.ts";
import { ImageId } from "@alloco/runtime/engine/SelfObjects.ts";
import { assert } from "@effect/vitest";
import * as Effect from "effect/Effect";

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
  startedAt: 0,
  until: 5000,
};

/**
 * Looks for the table check, two seconds and one minute after the first: in a row for the settle
 * period, and too far apart.
 */
export const events = [2000, 60_000].flatMap((at) => [
  { _tag: "candidate.Ready", at },
  { _tag: "candidate.NotReady", seen: "starting", at },
]);

export interface Knobs {
  /** The new version gets ready. */
  readonly good: boolean;
  /** A node reads the update's state as the driver gives it, or as the file shows it. */
  readonly reader: "durable" | "visible";
  /** A node may open the store when `mayBoot` lets it, or as soon as the update has ended. */
  readonly guard: "mayBoot" | "finished";
  /** The node takes changes once `settled` says so, or as soon as the new version was accepted. */
  readonly changes: "settled" | "accepted";
}

const started = { _tag: "Started" } as const;
/** For how many calls the engine stays away: one look a second, so longer than any deadline. */
const AWAY = 8;

/**
 * The node's containers, the store and its copy. A node opens the store only if no other has it
 * and the update's state lets it. The handlers stand in for those of `Updater.ts`.
 */
export const world =
  ({ good, reader, guard, changes }: Knobs) =>
  ({ call, read, peek }: TestWorld.Adversary<typeof Updater>) =>
    Effect.sync((): TestWorld.World<typeof Updater, TestWorld.Lost, never> => {
      let up: Node | null = "old";
      let store: "original" | "changed" = "original";
      let copy = false;
      let restored = false;
      let taken = false;
      let away = 0;
      /** A look found the new version down: only then a rollback has something to go on. */
      let down = false;
      const made = new Set<Node>(["old"]);
      const seen = reader === "durable" ? read : Effect.sync(peek);
      const admits = (state: State | undefined, node: Node) => {
        if (state === undefined) return false;
        const finished = state._tag === "Done" || state._tag === "RolledBack";
        if (guard === "finished" && finished) return true;
        const may = mayBoot(state);
        return (
          may === node || may === "any" || (may === "any but the candidate" && node !== "candidate")
        );
      };
      const boot = (node: Node) =>
        Effect.map(seen, (state) => {
          if (!made.has(node) || up !== null || !admits(state, node)) return;
          if (node === "candidate") store = "changed";
          if (node !== "candidate" || good) up = node;
        });
      /** A call to the engine, which does not answer while it is away. */
      const engine = <A>(name: string, apply: Effect.Effect<A>) =>
        call(
          name,
          Effect.suspend(() => {
            if (away === 0) return apply;
            away -= 1;
            return Effect.fail(TestWorld.Lost.make({ call: name }));
          }),
        );
      const stop = (node: Node) => Effect.sync(() => void (up = up === node ? null : up));
      /** The new container takes the name of the one before it, which is gone then. */
      const make = (node: Node, replaces: Node) =>
        Effect.andThen(
          Effect.sync(() => {
            made.delete(replaces);
            made.add(node);
          }),
          boot(node),
        );
      const runs = (node: Node) =>
        Effect.sync(() => {
          if (node === "candidate" && up !== node) down = true;
          return up === node;
        });
      const probe = (node: Node) =>
        Effect.map(engine(`${node}.probe`, runs(node)), (answers) =>
          answers ? ({ _tag: "Ready" } as const) : ({ _tag: "Gone", seen: "exited" } as const),
        );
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
          Starting: () => Effect.as(engine("candidate.start", make("candidate", "old")), started),
          Checking: () => probe("candidate"),
          Unsure: () => probe("candidate"),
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
          AwaitingPrevious: () =>
            Effect.as(engine("previous.start", make("previous", "old")), started),
          CheckingPrevious: () => probe("previous"),
        },
        chaos: {
          "the engine starts the new version again": boot("candidate"),
          "the engine starts the old node again": boot("old"),
          "the node that runs dies": Effect.sync(() => void (up = null)),
          "the engine goes away for a while": Effect.sync(() => void (away = AWAY)),
          "the new version takes changes": Effect.map(seen, (state) => {
            if (up !== "candidate" || state === undefined) return;
            const may = changes === "settled" ? settled(state) : state._tag === "Accepted";
            if (may) taken = true;
          }),
        },
        powerCut: Effect.sync(() => void (up = null)),
        nudge: (state) => (state._tag === "Stuck" ? { _tag: "Resume" } : undefined),
        check: (state) => {
          if (up === "previous" && store !== "original") {
            return "the previous version runs on a changed store";
          }
          if (up === "old" && store !== "original") return "the old node runs on a changed store";
          if (restored && up === "candidate") return "the failed version opened the restored store";
          if (taken && "failure" in state) return "a rollback takes back changes the node took";
          if (taken && copy) return "the node took changes while a copy could still replace them";
          if (state._tag === "RollingBack" && up === "candidate" && !down) {
            return "a version that runs is rolled back for want of an answer";
          }
          if (state._tag === "Done" && restored) return "done after the store was restored";
          if (state._tag === "RolledBack" && store !== "original") {
            return "rolled back onto a changed store";
          }
          return undefined;
        },
        settled: (state) => (settled(state) ? undefined : `ended in ${state._tag}`),
      };
    });

/** Only one updater runs: it holds `update.lock`. */
export const explore = (knobs: Knobs, faults: number) =>
  TestWorld.explore(Updater, {
    world: world(knobs),
    faults,
    exclusive: "the updater holds update.lock",
    maxSteps: 400,
  });

export const sound: Knobs = {
  good: true,
  reader: "durable",
  guard: "mayBoot",
  changes: "settled",
};
