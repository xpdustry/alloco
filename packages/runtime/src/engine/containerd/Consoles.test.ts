import * as BunServices from "@effect/platform-bun/BunServices";
import { assert, it, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Redacted from "effect/Redacted";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";

import * as Fifo from "../../host/Fifo.ts";
import * as Native from "../../host/Native.ts";
import type { RawChunk } from "../EngineTypes.ts";
import * as Masking from "../Masking.ts";
import * as Consoles from "./Consoles.ts";
import * as Logs from "./Logs.ts";
import * as TestConnection from "./TestConnection.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

it.effect("removes the first pipe when the second cannot be made", () =>
  Effect.gen(function* () {
    const removed: Array<string> = [];
    const consoles = Consoles.make({
      libc: TestConnection.libc({
        makeFifo: (path) =>
          path.endsWith("stderr") ? { ok: false, errno: 28 } : { ok: true, value: undefined },
      }),
      fs: FileSystem.makeNoop({
        makeDirectory: () => Effect.void,
        remove: (path) => Effect.sync(() => removed.push(path)),
      }),
      dir: "/run/io",
      logs: Logs.make({ fs: FileSystem.makeNoop({}), dir: "/logs" }),
      maskOf: () => Effect.succeed(Masking.make([])),
      owner: yield* Effect.scope,
    });
    const error = yield* Effect.flip(Effect.scoped(consoles.command("exec", "c", "e")));
    assert.include(error.message, "ENOSPC");
    assert.deepStrictEqual(removed, ["/run/io/c/e.stdout"]);
  }),
);

/** The pipes of a container that an earlier alloco started and whose process wrote `text`. */
const leftRunning = Effect.fnUntraced(function* (
  text: string,
  mask = Masking.make([]),
  owner?: Scope.Scope,
) {
  const fs = yield* FileSystem.FileSystem;
  const libc = yield* Native.loadContainers;
  const dir = yield* fs.makeTempDirectoryScoped();
  const logs = Logs.make({ fs, dir: `${dir}/logs` });
  const consoles = Consoles.make({
    libc,
    fs,
    dir,
    logs,
    maskOf: () => Effect.succeed(mask),
    owner: owner ?? (yield* Effect.scope),
  });
  yield* fs.makeDirectory(`${dir}/c`);
  const shim = yield* Scope.make();
  const ends = yield* Effect.forEach(
    ["stdout", "stderr"],
    (name) =>
      Effect.andThen(
        Fifo.make(libc, `${dir}/c/${name}`),
        Scope.provide(fs.open(`${dir}/c/${name}`, { flag: "r+" }), shim),
      ),
    { concurrency: 1 },
  );
  yield* Effect.forEach(ends.slice(0, 1), (stdout) => stdout.writeAll(encoder.encode(text)), {
    concurrency: 1,
  });
  return { consoles, logs, dir, exit: Scope.close(shim, Exit.void) };
});

const textOf = (chunks: ReadonlyArray<RawChunk>) =>
  chunks.map(({ chunk }) => decoder.decode(chunk)).join("");

layer(BunServices.layer, { buildPerTest: true })("consoles after a restart", (it) => {
  it.effect("has a worker's whole output as soon as it is adopted", () =>
    Effect.gen(function* () {
      const { consoles, logs, exit } = yield* leftRunning("result\n");
      yield* consoles.adopt("c", { console: false, output: "logged" });
      const pending = yield* Effect.forkChild(Effect.flip(consoles.settled("c")));
      yield* TestClock.adjust("6 seconds");
      const error = yield* Fiber.join(pending);
      assert.include(error, { _tag: "EngineOffline", containerId: "c" });
      yield* exit;
      yield* consoles.settled("c");
      const logged = yield* Stream.runCollect(logs.read("c"));
      assert.strictEqual(textOf(logged), "result\n");
    }),
  );

  it.effect("has nothing of a secret on disk, and loses no output that only looked like one", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const mask = Masking.make([Redacted.make("s3cr3t-value")]);
      const { consoles, logs, exit, dir } = yield* leftRunning("a s3cr3t-value b\nends s3c", mask);
      yield* consoles.adopt("c", { console: false, output: "logged" });
      yield* exit;
      yield* consoles.settled("c");
      const file = yield* fs.readFileString(`${dir}/logs/c/00000001.log`);
      assert.include(file, " stdout F a [alloco_secret] b\n");
      assert.notInclude(file, "s3cr3t");
      const logged = yield* Stream.runCollect(logs.read("c"));
      assert.strictEqual(textOf(logged), "a [alloco_secret] b\nends s3c");
    }),
  );

  it.effect("writes what it still holds back when alloco stops", () =>
    Effect.gen(function* () {
      const owner = yield* Scope.make();
      const mask = Masking.make([Redacted.make("s3cr3t-value")]);
      const { consoles, logs } = yield* leftRunning("ends s3c", mask, owner);
      yield* consoles.adopt("c", { console: false, output: "logged" });
      const early = yield* logs.read("c", { follow: true }).pipe(Stream.take(1), Stream.runCollect);
      assert.strictEqual(textOf(early), "ends ");
      yield* Scope.close(owner, Exit.void);
      const logged = yield* Stream.runCollect(logs.read("c"));
      assert.strictEqual(textOf(logged), "ends s3c");
    }),
  );

  it.effect("keeps streamed output for a session that attaches a moment later", () =>
    Effect.gen(function* () {
      const { consoles, exit } = yield* leftRunning("result\n");
      const settings = { console: false, output: "streamed" } as const;
      yield* consoles.adopt("c", settings);
      yield* TestClock.adjust("9 seconds");
      const { output } = yield* consoles.attach("c", { ...settings, isLive: true });
      yield* exit;
      const received = yield* Stream.runCollect(output);
      assert.strictEqual(textOf(received), "result\n");
    }),
  );

  it.effect("does not wait for a session once the container is removed", () =>
    Effect.gen(function* () {
      const { consoles, exit } = yield* leftRunning("result\n");
      yield* consoles.adopt("c", { console: false, output: "streamed" });
      yield* exit;
      yield* consoles.remove("c");
    }),
  );
});
