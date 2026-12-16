/**
 * Subprocess helper for `IdCounter.crash.test.ts`: opens the node's counter on `argv[2]` and mints
 * until killed, one in ten inside a commit body (a third of those rolled back), writing each ID it was
 * handed to stdout as it gets it.
 */
// oxlint-disable-next-line effecttsgo/node-builtin-import -- an unbuffered write, so the parent sees every ID handed out before the kill.
import * as NodeFS from "node:fs";

import { Ids } from "@alloco/contract";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as Effect from "effect/Effect";

import { CommitCoordinator } from "./Commit.ts";
import * as IdCounter from "./IdCounter.ts";
import * as ReadDb from "./ReadDb.ts";
import * as TestStore from "./TestStore.ts";

const [directory = ""] = process.argv.slice(2);

const said = (id: string) =>
  Effect.sync(() => {
    NodeFS.writeSync(1, `${id}\n`);
  });

const mintForever = Effect.gen(function* () {
  const readDb = yield* ReadDb.ReadDb;
  const commits = yield* CommitCoordinator;
  const installation = yield* ReadDb.installationId;
  const salt = IdCounter.saltOf(installation);
  const decision = yield* IdCounter.settle({
    dataDir: directory,
    inDatabase: readDb.read(IdCounter.highestInDatabase(salt)),
    sightings: IdCounter.NOTHING_SEEN,
  });
  const counter = yield* IdCounter.reserving(directory, decision, salt);
  yield* IdCounter.mintWith(counter);
  // One commit in ten: enough rolled back and committed bodies, few enough fsyncs for a slow disk.
  for (let step = 0; ; step++) {
    if (step % 10 !== 0) {
      yield* Effect.flatMap(Ids.make("unt"), said);
      continue;
    }
    yield* commits
      .commit(
        Effect.gen(function* () {
          const id = yield* Ids.make("org");
          yield* said(id);
          yield* TestStore.insertOrganisation(id, String(step));
          if (step % 30 === 0) return yield* Effect.fail("rolled back");
          return { result: undefined };
        }),
      )
      .pipe(Effect.ignore);
  }
});

if (import.meta.main) {
  NodeRuntime.runMain(
    Effect.scoped(mintForever).pipe(
      TestStore.boot(TestStore.database(directory)),
      Effect.provide(TestStore.platform),
    ),
  );
}
