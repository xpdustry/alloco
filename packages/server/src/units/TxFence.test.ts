/**
 * Engine, host, console and password calls refuse to start while the one SQLite write
 * transaction is open.
 */
import { Ownership } from "@alloco/contract";
import * as TxScope from "@alloco/core/locks/TxScope.ts";
import * as ConsoleBroker from "@alloco/runtime/console/ConsoleBroker.ts";
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import type { ContainerId } from "@alloco/runtime/engine/EngineTypes.ts";
import * as FakeEngine from "@alloco/runtime/engine/FakeEngine.ts";
import * as FakeHost from "@alloco/runtime/host/FakeHost.ts";
import { Host } from "@alloco/runtime/host/Host.ts";
import { assert, layer } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";

import * as Credentials from "#access/CredentialSecrets.ts";
import { CHEAP_PASSWORD_HASH, PASSWORD } from "#access/TestAccess.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import * as TestStore from "#store/TestStore.ts";

const IMAGE = "registry.example/console:1";
const UNIT = "unt_console";
/** Never attached: unfenced, its calls fail or wait in the ring instead of dying. */
const DETACHED = "unt_detached";

const zone = (directory: string) =>
  Layer.mergeAll(
    Credentials.layer({ passwordHash: CHEAP_PASSWORD_HASH }),
    ConsoleBroker.layer({ consoleDir: `${directory}/console` }),
  ).pipe(
    Layer.provideMerge(TestStore.layer(directory)),
    Layer.provideMerge(FakeEngine.layer()),
    Layer.provideMerge(FakeHost.layer),
  );

const consoleContainer = Effect.gen(function* () {
  const control = yield* FakeEngine.FakeEngineControl;
  const engine = yield* Engine;
  yield* control.addImage(IMAGE);
  const id: ContainerId = yield* engine.createContainer({
    name: "console",
    kind: "server",
    image: IMAGE,
    user: { uid: Ownership.containerUid(1000), gid: Ownership.containerGid(1000) },
    resources: { cpuMillis: 1000, memoryBytes: 512 * 1024 * 1024 },
    network: { mode: "none" },
    console: true,
  });
  yield* engine.startContainer(id);
  return id;
});

/** Whether `call`, made from inside a commit body, died at the transaction fence. */
const fencedInsideCommit = Effect.fn("TxFence.fencedInsideCommit")(function* <A, E>(
  call: Effect.Effect<A, E>,
) {
  const commits = yield* CommitCoordinator;
  const exit = yield* Effect.exit(commits.commit(call.pipe(Effect.as({ result: undefined }))));
  return (
    Exit.isFailure(exit) &&
    Cause.hasDies(exit.cause) &&
    String(Cause.squash(exit.cause)).includes("inside a write transaction")
  );
});

layer(TestStore.platform, { buildPerTest: true })("tx fence", (it) => {
  it.effect("dies on engine, host and password work inside a commit body", () =>
    Effect.gen(function* () {
      const directory = yield* TestStore.dataDir;
      yield* Effect.gen(function* () {
        const engine = yield* Engine;
        const host = yield* Host;
        const credentials = yield* Credentials.Credentials;

        const fenced = yield* Effect.all(
          [
            fencedInsideCommit(engine.ping),
            fencedInsideCommit(engine.listContainers()),
            fencedInsideCommit(host.statPath("/srv", "world")),
            fencedInsideCommit(host.removeTree("/srv/world")),
            fencedInsideCommit(credentials.hashPassword(PASSWORD)),
            fencedInsideCommit(
              credentials.verifyPassword(PASSWORD, "$argon2id$v=19$m=1,t=1,p=1$AA$AA"),
            ),
          ],
          { concurrency: 1 },
        );

        assert.deepStrictEqual(fenced, [true, true, true, true, true, true]);
      }).pipe(TestStore.boot(zone(directory)));
    }),
  );

  it.effect("dies on console reads, writes and attach stdin inside a commit body", () =>
    Effect.gen(function* () {
      const directory = yield* TestStore.dataDir;
      yield* Effect.scoped(
        Effect.gen(function* () {
          const engine = yield* Engine;
          const broker = yield* ConsoleBroker.ConsoleBroker;
          const id = yield* consoleContainer;
          yield* broker.attach(UNIT, id, 1);
          const session = yield* engine.attach(id);
          const stdin = new TextEncoder().encode("say hi\n");

          const fenced = yield* Effect.all(
            [
              fencedInsideCommit(broker.write(DETACHED, "say hi")),
              fencedInsideCommit(broker.readAfter(DETACHED)),
              fencedInsideCommit(broker.waitForLine(DETACHED, "never", { timeoutMs: 1 })),
              fencedInsideCommit(broker.attach(UNIT, id, 2)),
              fencedInsideCommit(broker.detach(DETACHED)),
              fencedInsideCommit(session.write(stdin)),
            ],
            { concurrency: 1 },
          );

          assert.deepStrictEqual(fenced, [true, true, true, true, true, true]);
          yield* broker.write(UNIT, "say hi");
          yield* session.write(stdin);
        }),
      ).pipe(TestStore.boot(zone(directory)));
    }),
  );

  it.effect("lets external work run around a commit and in-memory updates run in hotUpdates", () =>
    Effect.gen(function* () {
      const directory = yield* TestStore.dataDir;
      yield* Effect.gen(function* () {
        const commits = yield* CommitCoordinator;
        const engine = yield* Engine;
        const updated = yield* Ref.make(false);

        yield* engine.ping;
        yield* commits.commit(
          Effect.succeed({
            result: undefined,
            hotUpdates: [
              TxScope.assertOutsideWriteTx("test.hotUpdate").pipe(
                Effect.andThen(Ref.set(updated, true)),
              ),
            ],
          }),
        );
        yield* engine.ping;

        const ran = yield* Ref.get(updated);

        assert.isTrue(ran, "the in-memory hot update ran outside the write transaction");
      }).pipe(TestStore.boot(zone(directory)));
    }),
  );
});
