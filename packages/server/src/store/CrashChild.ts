import { Ids } from "@alloco/contract";
/** Subprocess helper for `Durability.test.ts`: commits one org and SIGKILLs itself at the crash point in `argv[3]`. */
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as Commit from "./Commit.ts";
import { Failpoints } from "./Failpoints.ts";
import * as ReadDb from "./ReadDb.ts";
import * as TestStore from "./TestStore.ts";
import * as WriteDb from "./WriteDb.ts";

export const CRASH_POINTS = [
  "beforeCommit",
  "inBody",
  "beforeCommitFinish",
  "sqliteFull",
  "afterCommit",
  "inHotUpdate",
  "inEventHook",
] as const;

const [directory = "", point = ""] = process.argv.slice(2);

const stopAt = (at: string) =>
  at === point ? Effect.sync(() => process.kill(process.pid, "SIGKILL")) : Effect.void;

const failpoints = Layer.succeed(
  Failpoints,
  Failpoints.of({
    hit: stopAt,
    arm: () => Effect.void,
    armHere: () => Effect.void,
    holdOn: () => Effect.void,
    disarm: () => Effect.void,
  }),
);

const store = Commit.layer.pipe(
  Layer.provideMerge(ReadDb.layer),
  Layer.provideMerge(WriteDb.layer({ filename: TestStore.databaseFile(directory) })),
  Layer.provideMerge(failpoints),
  Layer.provide(TestStore.recording(() => stopAt("inEventHook"))),
);

const commitOnce = Effect.gen(function* () {
  const id = yield* Ids.make("org");
  const commits = yield* Commit.CommitCoordinator;
  yield* commits.commit(
    Effect.gen(function* () {
      yield* TestStore.insertOrganisation(id, "crash");
      yield* stopAt("inBody");
      return {
        result: undefined,
        hotUpdates: [stopAt("inHotUpdate")],
        events: [TestStore.draft("resource.deleted", id)],
      };
    }),
  );
});

if (import.meta.main) {
  // No node counter here: a counter of the process's own, as tests mint with.
  Ids.mintWith(Ids.counted(Ids.inMemory()));
  NodeRuntime.runMain(commitOnce.pipe(TestStore.boot(store), Effect.provide(TestStore.platform)));
}
