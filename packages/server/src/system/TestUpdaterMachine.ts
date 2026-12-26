import type * as Machine from "@alloco/core/machines/Machine.ts";
import * as TestWorld from "@alloco/core/machines/TestWorld.ts";
import { ContainerId } from "@alloco/runtime/engine/EngineTypes.ts";
import { ImageId } from "@alloco/runtime/engine/SelfObjects.ts";
import { assert } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { mayBoot, Updater } from "./UpdaterMachine.ts";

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
  deadlineSeconds: 3,
  looks: 2,
  startedAt: 0,
  until: 3000,
};

export interface Knobs {
  /** The new version gets ready. */
  readonly good: boolean;
  /** A node reads the update's state as the driver gives it, or as the file shows it. */
  readonly reader: "durable" | "visible";
  /** A node may open the store when `mayBoot` names it, or as soon as the update has ended. */
  readonly guard: "mayBoot" | "finished";
}

const started = { _tag: "Started" } as const;

/**
 * The node's containers, the store and its copy. A node opens the store only if no other has it
 * and the update's state lets it. The handlers stand in for those of `Updater.ts`.
 */
export const world =
  ({ good, reader, guard }: Knobs) =>
  ({ call, read, peek }: TestWorld.Adversary<typeof Updater>) =>
    Effect.sync((): TestWorld.World<typeof Updater, TestWorld.Lost, never> => {
      let up: Node | null = "old";
      let store: "original" | "changed" = "original";
      let copy = false;
      let restored = false;
      let accepted = false;
      const made = new Set<Node>(["old"]);
      const seen = reader === "durable" ? read : Effect.sync(peek);
      const admits = (state: State | undefined, node: Node) => {
        if (state === undefined) return false;
        const finished = state._tag === "Done" || state._tag === "RolledBack";
        return guard === "finished" && finished ? true : mayBoot(state) === node;
      };
      const boot = (node: Node) =>
        Effect.map(seen, (state) => {
          if (!made.has(node) || up !== null || !admits(state, node)) return;
          if (node === "candidate") store = "changed";
          if (node !== "candidate" || good) up = node;
        });
      const stop = (node: Node) => Effect.sync(() => void (up = up === node ? null : up));
      const make = (node: Node) =>
        Effect.andThen(
          Effect.sync(() => void made.add(node)),
          boot(node),
        );
      const runs = (node: Node) => Effect.sync(() => up === node);
      const probe = (node: Node) =>
        Effect.map(call(`${node}.probe`, runs(node)), (answers) =>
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
            call("old.stop", stop("old")).pipe(
              Effect.andThen(call("store.copy", copyStore)),
              Effect.as({ _tag: "Copied", backup: { database: "d", settings: "s" } } as const),
            ),
          Starting: () => Effect.as(call("candidate.start", make("candidate")), started),
          Checking: () => probe("candidate"),
          RollingBack: (state) =>
            call("candidate.stop", stop("candidate")).pipe(
              Effect.andThen(call("old.stop", stop("old"))),
              Effect.andThen(
                state.backup === null ? Effect.void : call("store.restore", restoreStore),
              ),
              Effect.as({ _tag: "Restored" } as const),
            ),
          AwaitingPrevious: () => Effect.as(call("previous.start", make("previous")), started),
          CheckingPrevious: () => probe("previous"),
        },
        chaos: {
          "the engine starts the new version again": boot("candidate"),
          "the engine starts the old node again": boot("old"),
          "the node that runs dies": Effect.sync(() => void (up = null)),
          "the new version learns the update is done": Effect.map(seen, (state) => {
            if (up === "candidate" && state?._tag === "Done") accepted = true;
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
          if (accepted && "failure" in state) {
            return "a rollback takes back changes the node accepted";
          }
          if (state._tag === "Done" && restored) return "done after the store was restored";
          if (state._tag === "RolledBack" && store !== "original") {
            return "rolled back onto a changed store";
          }
          return undefined;
        },
        settled: (state) =>
          state._tag === "Done" || state._tag === "RolledBack"
            ? undefined
            : `ended in ${state._tag}`,
      };
    });

/** Only one updater runs: it holds `update.lock`. */
export const explore = (knobs: Knobs, faults: number) =>
  TestWorld.explore(Updater, {
    world: world(knobs),
    faults,
    exclusive: "the updater holds update.lock",
  });

export const sound: Knobs = { good: true, reader: "durable", guard: "mayBoot" };
