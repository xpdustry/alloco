import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import { TestClock } from "effect/testing";

import { Images as Api, Leases, Streaming, Transfer } from "./ContainerdMessages.ts";
import * as Images from "./Images.ts";
import * as Signals from "./Signals.ts";
import * as TestConnection from "./TestConnection.ts";

const pulling = (streamed: ReadonlyArray<Uint8Array>) => {
  const { connection } = TestConnection.make(
    [
      TestConnection.on(Leases.Create, () => Effect.succeed({})),
      TestConnection.on(Leases.Delete, () => Effect.succeed({})),
      TestConnection.on(Transfer.Transfer, () => Effect.never),
    ],
    streamed,
  );
  const images = Images.make({
    connection,
    architecture: "amd64",
    resolveImage: () => Effect.succeed("sha256:a"),
  });
  const auth = { username: "u", password: Redacted.make("p"), serveraddress: "" };
  return Effect.flip(images.pullImage("reg.example/a:1", auth));
};

it("names a snapshot by the layers below it", () => {
  const [first, second] = [`sha256:${"a".repeat(64)}`, `sha256:${"b".repeat(64)}`];
  assert.strictEqual(Images.chainIdOf([first]), first);
  // `printf 'sha256:aa… sha256:bb…' | sha256sum`, digests in full.
  assert.strictEqual(
    Images.chainIdOf([first, second]),
    "sha256:ccd722928bd92476ba1745586fed6e45a102504185ad88cd89e01ff116fd146c",
  );
});

it.effect("reads a signal by name, number or real-time offset", () =>
  Effect.gen(function* () {
    const names = ["SIGTERM", "kill", "9", "SIGRTMIN+3", "RTMAX-1"];
    const numbers = yield* Effect.forEach(names, (name) => Signals.parse("stop", name), {
      concurrency: 1,
    });
    assert.deepStrictEqual(numbers, [15, 9, 9, 37, 63]);
    const refused = yield* Effect.flip(Signals.parse("stop", "SIGNOPE"));
    assert.strictEqual(refused._tag, "EngineBadRequest");
  }),
);

it.effect("gives up on an auth stream containerd never opens", () =>
  Effect.gen(function* () {
    const failing = yield* Effect.forkChild(pulling([]));
    yield* TestClock.adjust("30 seconds");
    const error = yield* Fiber.join(failing);
    assert.include(error.message, "did not open a");
  }),
);

it.effect("ends a pull whose request for credentials is unreadable", () =>
  Effect.gen(function* () {
    const message = (value: Uint8Array) =>
      Result.getOrThrow(Streaming.Stream.response.encode({ value }));
    const error = yield* pulling([message(new Uint8Array()), message(new Uint8Array([10, 200]))]);
    assert.strictEqual(error._tag, "EngineError");
  }),
);

it.effect("conditions image deletion on the digest that held the tag when listed", () =>
  Effect.gen(function* () {
    const name = "docker.io/library/server:latest";
    const digest = `sha256:${"a".repeat(64)}`;
    const { connection, calls } = TestConnection.make([
      TestConnection.on(Api.List, () => Effect.succeed({ images: [{ name, target: { digest } }] })),
      TestConnection.on(Api.Delete, (request) => {
        assert.strictEqual(request.target?.digest, digest);
        return Effect.succeed({});
      }),
    ]);
    const images = Images.make({
      connection,
      architecture: "amd64",
      resolveImage: () => Effect.succeed(digest),
    });
    const changed = yield* Effect.flip(images.removeImage(name, `sha256:${"b".repeat(64)}`));
    assert.strictEqual(changed._tag, "EngineNotFound");
    yield* images.removeImage(name);
    assert.deepStrictEqual(calls, ["List", "List", "Delete"]);
  }),
);
