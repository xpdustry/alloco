import * as NodeChildProcess from "node:child_process";

import { Ownership } from "@alloco/contract";
import * as BunFileSystem from "@effect/platform-bun/BunFileSystem";
import { assert, describe, it, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as PlatformError from "effect/PlatformError";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as Str from "effect/String";
import * as TestClock from "effect/testing/TestClock";

import { Engine } from "#engine/Engine.ts";
import type { ContainerId } from "#engine/EngineTypes.ts";
import * as FakeEngine from "#engine/FakeEngine.ts";
import * as Masking from "#engine/Masking.ts";

import * as ConsoleBroker from "./ConsoleBroker.ts";
import * as Lines from "./ConsoleLines.ts";
import * as Ring from "./ConsoleRingBuffer.ts";

const UNIT = "unt_01jz0000000000000000000000";
const IMAGE = "alloco/game:1";
const encoder = new TextEncoder();
const decoder = new TextDecoder();

const tempDir = Effect.flatMap(FileSystem.FileSystem, (fs) =>
  fs.makeTempDirectoryScoped({ prefix: "alloco-console-" }),
);

const ringIn = (dir: string, options: Omit<Ring.RingOptions, "dir"> = {}) =>
  Ring.make({ dir, ...options });

const draft = (text: string): Ring.LineDraft => ({ stream: "stdout", text: Masking.ownText(text) });

const texts = (lines: ReadonlyArray<Ring.ConsoleLine>) => Arr.map(lines, (line) => line.text);

const seqs = (lines: ReadonlyArray<Ring.ConsoleLine>) => Arr.map(lines, (line) => line.seq);

const segmentsOf = (dir: string) =>
  Effect.flatMap(FileSystem.FileSystem, (fs) => fs.readDirectory(`${dir}/${UNIT}`)).pipe(
    Effect.map(Arr.sort(Order.String)),
  );

/**
 * The node's file system, out of space for appends while `full` holds: reads still work, as on a
 * full disk, and root is refused too, which a file's mode would not do.
 */
const fullDisk = Effect.fn("fullDisk")(function* (full: Ref.Ref<boolean>) {
  const fs = yield* FileSystem.FileSystem;
  return FileSystem.FileSystem.of({
    ...fs,
    writeFile: (path, data, options) =>
      Effect.flatMap(Ref.get(full), (isFull) =>
        isFull && options?.flag === "a"
          ? Effect.fail(
              PlatformError.systemError({
                _tag: "Unknown",
                module: "FileSystem",
                method: "writeFile",
                description: "ENOSPC: no space left on device",
                pathOrDescriptor: path,
              }),
            )
          : fs.writeFile(path, data, options),
      ),
  });
});

const appendEach = (ring: Ring.Ring, lines: ReadonlyArray<string>) =>
  Effect.forEach(lines, (text) => ring.append(UNIT, [draft(text)]), { concurrency: 1 });

const numbered = (prefix: string, count: number, from = 1) =>
  Arr.makeBy(count, (n) => `${prefix} ${n + from}`);

describe("runtime/console/Lines", () => {
  it("decodes UTF-8 across chunk edges, drops CR and frames the last line on flush", () => {
    const framer = Lines.framer();
    const bytes = encoder.encode("héllo wörld\r\nsecond ✓\npartial");
    const split = bytes.indexOf(0xc3) + 1;
    assert.deepStrictEqual(framer.push(bytes.subarray(0, split)), []);
    assert.deepStrictEqual(framer.push(bytes.subarray(split)), ["héllo wörld", "second ✓"]);
    assert.deepStrictEqual(framer.flush(), ["partial"]);
    assert.deepStrictEqual(framer.flush(), []);
  });

  it("cuts a line that never ends into bounded pieces, keeping surrogate pairs whole", () => {
    const framer = Lines.framer();
    const long = `${"a".repeat(Lines.MAX_LINE_CHARS - 1)}😀${"b".repeat(10)}`;
    const lines = [...framer.push(encoder.encode(long)), ...framer.flush()];
    assert.deepStrictEqual(
      Arr.map(lines, (line) => line.length),
      [Lines.MAX_LINE_CHARS - 1, 12],
    );
    assert.strictEqual(Arr.join(lines, ""), long);
  });
});

layer(BunFileSystem.layer, { buildPerTest: true })("runtime/console/Ring", (it) => {
  it.effect(
    "numbers lines, reads after a cursor in pages, and resumes numbering after reopen",
    () =>
      Effect.gen(function* () {
        const dir = yield* tempDir;
        const ring = yield* ringIn(dir, { segmentBytes: 256 });
        const batch = yield* ring.append(UNIT, Arr.map(numbered("line", 12), draft));
        assert.deepStrictEqual(
          seqs(batch.lines),
          Arr.makeBy(12, (n) => n + 1),
        );
        yield* appendEach(ring, numbered("line", 8, 13));

        const page = yield* ring.readAfter(UNIT, 5, 4);
        assert.deepStrictEqual(texts(page.lines), ["line 6", "line 7", "line 8", "line 9"]);
        assert.strictEqual(page.lastSeq, 20);
        assert.isFalse(page.truncated);
        const tail = yield* ring.readAfter(UNIT, 17);
        assert.deepStrictEqual(texts(tail.lines), ["line 18", "line 19", "line 20"]);
        assert.isAbove((yield* segmentsOf(dir)).length, 1);

        const reopened = yield* ringIn(dir, { segmentBytes: 256 });
        const resumedAt = yield* reopened.lastSeq(UNIT);
        assert.strictEqual(resumedAt, 20);
        const next = yield* reopened.append(UNIT, [draft("after restart")]);
        assert.deepStrictEqual(seqs(next.lines), [21]);
        const all = yield* reopened.readAfter(UNIT, 0);
        assert.deepStrictEqual(
          seqs(all.lines),
          Arr.makeBy(21, (n) => n + 1),
        );
      }),
  );

  it.effect(
    "drops whole oldest segments over the size cap, and reports the gap to old cursors",
    () =>
      Effect.gen(function* () {
        const dir = yield* tempDir;
        const ring = yield* ringIn(dir, { maxBytes: 1024, segmentBytes: 256 });
        yield* appendEach(ring, numbered("output line number", 60));
        const fs = yield* FileSystem.FileSystem;
        const names = yield* segmentsOf(dir);
        const sizes = yield* Effect.forEach(
          names,
          (name) => Effect.map(fs.stat(`${dir}/${UNIT}/${name}`), (info) => Number(info.size)),
          { concurrency: 1 },
        );
        assert.isAtMost(
          Arr.reduce(sizes, 0, (sum, size) => sum + size),
          1024,
        );
        const page = yield* ring.readAfter(UNIT, 0, 1);
        assert.isTrue(page.truncated);
        assert.isAbove(page.lines[0]?.seq ?? 0, 1);
        assert.strictEqual(page.lastSeq, 60);
        const fresh = yield* ring.readAfter(UNIT, 59);
        assert.isFalse(fresh.truncated);
        assert.deepStrictEqual(texts(fresh.lines), ["output line number 60"]);
      }),
  );

  it.effect("reads a range's newest lines across segments, and says when it aged out", () =>
    Effect.gen(function* () {
      const dir = yield* tempDir;
      const ring = yield* ringIn(dir, { segmentBytes: 256 });
      yield* appendEach(ring, numbered("line", 30));
      assert.isAbove((yield* segmentsOf(dir)).length, 2);

      const matching = (first: number) =>
        ring.lastMatching(UNIT, first, (line) => line.text === "line 5" || line.text === "line 7");
      const latest = yield* matching(1);
      const laterRun = yield* matching(8);
      assert.strictEqual(latest?.seq, 7);
      assert.isUndefined(laterRun);
      const range = yield* ring.readRange(UNIT, { firstSeq: 5, lastSeq: 24 });
      assert.deepStrictEqual(
        seqs(range.lines),
        Arr.makeBy(20, (n) => n + 5),
      );
      assert.deepStrictEqual([range.truncated, range.available], [false, true]);
      const tail = yield* ring.readRange(UNIT, { firstSeq: 5, lastSeq: 24 }, 3);
      assert.deepStrictEqual(texts(tail.lines), ["line 22", "line 23", "line 24"]);
      assert.deepStrictEqual([tail.truncated, tail.available], [true, true]);
      const open = yield* ring.readRange(UNIT, { firstSeq: 29, lastSeq: null });
      assert.deepStrictEqual(texts(open.lines), ["line 29", "line 30"]);
      const silent = yield* ring.readRange(UNIT, { firstSeq: 31, lastSeq: 30 });
      assert.deepStrictEqual([silent.lines, silent.available], [[], true]);

      yield* TestClock.adjust("8 days");
      yield* ring.append(UNIT, [draft("later")]);
      const expired = yield* matching(1);
      assert.isUndefined(expired);
      const aged = yield* ring.readRange(UNIT, { firstSeq: 5, lastSeq: 24 });
      assert.deepStrictEqual([aged.lines, aged.truncated, aged.available], [[], false, false]);
      const fresh = yield* ring.readRange(UNIT, { firstSeq: 31, lastSeq: null });
      assert.deepStrictEqual(texts(fresh.lines), ["later"]);
    }),
  );

  it.effect("expires lines past retention yet keeps numbering where it was", () =>
    Effect.gen(function* () {
      const dir = yield* tempDir;
      const ring = yield* ringIn(dir, { segmentBytes: 128 });
      yield* appendEach(ring, numbered("old", 10));
      yield* TestClock.adjust("6 days");
      yield* ring.append(UNIT, [draft("recent")]);
      yield* TestClock.adjust("2 days");

      const page = yield* ring.readAfter(UNIT, 0);
      assert.deepStrictEqual(texts(page.lines), ["recent"]);
      assert.isTrue(page.truncated);

      yield* TestClock.adjust("6 days");
      const empty = yield* ring.readAfter(UNIT, 0);
      assert.deepStrictEqual(empty.lines, []);
      assert.strictEqual(empty.lastSeq, 11);

      const reopened = yield* ringIn(dir, { segmentBytes: 128 });
      const next = yield* reopened.append(UNIT, [draft("new")]);
      assert.deepStrictEqual(seqs(next.lines), [12]);
    }),
  );

  it.effect("keeps 7 days and 100 MiB per unit by default", () =>
    Effect.sync(() => {
      assert.strictEqual(Ring.RETENTION_MS, 7 * Ring.DAY_MS);
      assert.strictEqual(Ring.DEFAULT_MAX_BYTES, 100 * 1024 * 1024);
      assert.isBelow(Ring.DEFAULT_SEGMENT_BYTES, Ring.DEFAULT_MAX_BYTES);
    }),
  );

  it.effect("skips a torn last record and starts a fresh segment after it", () =>
    Effect.gen(function* () {
      const dir = yield* tempDir;
      const ring = yield* ringIn(dir);
      yield* ring.append(UNIT, [draft("whole")]);
      const fs = yield* FileSystem.FileSystem;
      const [name] = yield* segmentsOf(dir);
      yield* fs.writeFile(`${dir}/${UNIT}/${name ?? ""}`, encoder.encode('{"seq":2,"at'), {
        flag: "a",
      });
      const reopened = yield* ringIn(dir);
      const next = yield* reopened.append(UNIT, [draft("after tear")]);
      assert.deepStrictEqual(seqs(next.lines), [2]);
      const page = yield* reopened.readAfter(UNIT, 0);
      assert.deepStrictEqual(texts(page.lines), ["whole", "after tear"]);
      assert.strictEqual((yield* segmentsOf(dir)).length, 2);
    }),
  );

  it.effect("numbers lines in memory for a unit id that is not a plain directory name", () =>
    Effect.gen(function* () {
      // The ring one level below a directory of its own, so `../escape` is this test's alone.
      const dir = `${yield* tempDir}/ring`;
      const ring = yield* ringIn(dir);
      const appended = yield* ring.append("../escape", [draft("x"), draft("y")]);
      assert.deepStrictEqual(seqs(appended.lines), [1, 2]);
      assert.strictEqual(appended.failure?.detail, "invalid unit id");
      const unread = yield* Effect.flip(ring.readAfter("../escape", 0));
      assert.strictEqual(unread.detail, "invalid unit id");
      const escaped = yield* FileSystem.FileSystem.pipe(
        Effect.flatMap((fs) => fs.exists(`${dir}/../escape`)),
      );
      assert.isFalse(escaped);
    }),
  );

  it.effect("keeps every record, however large, and the whole ring within maxBytes", () =>
    Effect.gen(function* () {
      const dir = yield* tempDir;
      const fs = yield* FileSystem.FileSystem;
      const ring = yield* ringIn(dir, { maxBytes: 256 });
      const huge = yield* ring.append(UNIT, [draft("x".repeat(1024))]);
      assert.isUndefined(huge.failure);
      const batch = yield* ring.append(UNIT, Arr.map(numbered("batched line", 20), draft));
      assert.isUndefined(batch.failure);

      const names = yield* segmentsOf(dir);
      const sizes = yield* Effect.forEach(
        names,
        (name) => Effect.map(fs.stat(`${dir}/${UNIT}/${name}`), (info) => Number(info.size)),
        { concurrency: 1 },
      );
      assert.isAtMost(
        Arr.reduce(sizes, 0, (sum, size) => sum + size),
        256,
      );
      const page = yield* ring.readAfter(UNIT, 20);
      assert.deepStrictEqual(texts(page.lines).at(-1), "batched line 20");

      const alone = yield* tempDir;
      const single = yield* ringIn(alone, { maxBytes: 256 });
      yield* single.append(UNIT, [draft("é".repeat(1024))]);
      const [kept] = (yield* single.readAfter(UNIT, 0)).lines;
      assert.isTrue(kept !== undefined && Str.endsWith(Ring.TRUNCATED_MARKER)(kept.text));
      assert.isTrue(kept !== undefined && Str.startsWith("éé")(kept.text));
      const [only] = yield* segmentsOf(alone);
      const onDisk = yield* fs.stat(`${alone}/${UNIT}/${only ?? ""}`);
      assert.isAtMost(Number(onDisk.size), 256);
    }),
  );

  it.effect("numbers and hands on lines when the disk refuses them, and persists again later", () =>
    Effect.gen(function* () {
      const dir = yield* tempDir;
      const full = yield* Ref.make(false);
      const disk = yield* fullDisk(full);
      const ring = yield* ringIn(dir).pipe(Effect.provideService(FileSystem.FileSystem, disk));
      yield* ring.append(UNIT, [draft("first")]);
      yield* Ref.set(full, true);
      const refused = yield* ring.append(UNIT, [draft("second")]);
      assert.deepStrictEqual(seqs(refused.lines), [2]);
      assert.strictEqual(refused.failure?.operation, "append");
      yield* Ref.set(full, false);
      const later = yield* ring.append(UNIT, [draft("third")]);
      assert.deepStrictEqual(seqs(later.lines), [3]);
      assert.isUndefined(later.failure);
      const page = yield* ring.readAfter(UNIT, 0);
      assert.deepStrictEqual(texts(page.lines), ["first", "third"]);
    }),
  );
});

const brokerOn = (
  dir: string,
  engine: Context.Context<Engine | FakeEngine.FakeEngineControl>,
  options: Omit<ConsoleBroker.Options, "consoleDir"> = {},
) =>
  Layer.build(
    ConsoleBroker.layer({ consoleDir: dir, ...options }).pipe(
      Layer.provide(Layer.succeedContext(engine)),
    ),
  );

/** Runs `test` against a broker over a fresh FakeEngine and console directory. */
const withBroker = Effect.fn("withBroker")(function* <A, E, R>(test: Effect.Effect<A, E, R>) {
  const dir = yield* tempDir;
  const engine = yield* Layer.build(FakeEngine.layer());
  const broker = yield* brokerOn(dir, engine);
  return yield* Effect.provideContext(test, Context.merge(engine, broker));
});

const container = Effect.fn("container")(function* (
  name: string,
  secrets: ReadonlyArray<string> = [],
) {
  const control = yield* FakeEngine.FakeEngineControl;
  const engine = yield* Engine;
  yield* control.addImage(IMAGE);
  const id = yield* engine.createContainer({
    name,
    kind: "server",
    image: IMAGE,
    user: { uid: Ownership.containerUid(1000), gid: Ownership.containerGid(1000) },
    resources: { cpuMillis: 1000, memoryBytes: 512 * 1024 * 1024 },
    network: { mode: "none" },
    console: true,
    alsoSecret: Arr.map(secrets, (secret) => Redacted.make(secret)),
  });
  yield* engine.startContainer(id);
  return id;
});

const output = (id: ContainerId, text: string, stream: "stdout" | "stderr" = "stdout") =>
  Effect.flatMap(FakeEngine.FakeEngineControl, (control) =>
    control.writeOutput(id, { stream, chunk: encoder.encode(text) }),
  );

const attaches = Effect.flatMap(FakeEngine.FakeEngineControl, (control) =>
  Effect.map(
    control.calls,
    Arr.filter((call) => call === "attach"),
  ),
);

/** Until `n` subscriptions (pattern waits among them) listen to the unit's live lines. */
const listening = (n: number) =>
  Effect.flatMap(ConsoleBroker.ConsoleBroker, (broker) =>
    Effect.yieldNow.pipe(
      Effect.andThen(broker.subscribers(UNIT)),
      Effect.repeat({ until: (count) => count >= n }),
    ),
  );

/** The unit's next `n` live lines, subscribed before this returns. */
const nextLines = Effect.fn("nextLines")(function* (n: number) {
  const broker = yield* ConsoleBroker.ConsoleBroker;
  const live = yield* broker.subscribe(UNIT);
  return yield* live.pipe(Stream.take(n), Stream.runCollect, Effect.forkScoped);
});

/**
 * The engine, but each attach streams `chunks(n)` (n from 1) and then ends, as the engine's does
 * when the run exits; `released` completes once the first attach's scope closed.
 */
const endingAttach = Effect.fn("endingAttach")(function* (
  base: Context.Context<Engine | FakeEngine.FakeEngineControl>,
  chunks: (attach: number) => ReadonlyArray<string>,
) {
  const attaches = yield* Ref.make(0);
  const released = yield* Deferred.make<void>();
  const engine = Context.get(base, Engine);
  const wrapped = Engine.of({
    ...engine,
    attach: Effect.fn("endingAttach.attach")(function* () {
      const n = yield* Ref.updateAndGet(attaches, (count) => count + 1);
      yield* Effect.addFinalizer(() => Deferred.succeed(released, undefined));
      return {
        output: Stream.fromIterable(
          Arr.map(chunks(n), (text) => ({
            stream: "stdout" as const,
            chunk: Masking.encode(Masking.ownText(text)),
          })),
        ),
        write: () => Effect.void,
      };
    }),
  });
  return { context: Context.add(base, Engine, wrapped), attaches, released };
});

layer(BunFileSystem.layer, { buildPerTest: true })("runtime/console/ConsoleBroker", (it) => {
  it.effect("attaches once per run and fans every line out to the ring and each subscriber", () =>
    withBroker(
      Effect.gen(function* () {
        const broker = yield* ConsoleBroker.ConsoleBroker;
        const id = yield* container("game");
        const first = yield* nextLines(3);
        const second = yield* nextLines(3);
        yield* broker.attach(UNIT, id, 1);
        yield* broker.attach(UNIT, id, 1);
        assert.strictEqual((yield* attaches).length, 1);

        yield* output(id, "Starting\nLoading wor");
        yield* output(id, "ld\n");
        yield* output(id, "warning: slow\n", "stderr");
        const seen = yield* Fiber.join(first);
        assert.deepStrictEqual(texts(seen), ["Starting", "Loading world", "warning: slow"]);
        assert.deepStrictEqual(
          Arr.map(seen, (line) => [line.seq, line.stream]),
          [
            [1, "stdout"],
            [2, "stdout"],
            [3, "stderr"],
          ],
        );
        const alsoSeen = yield* Fiber.join(second);
        assert.deepStrictEqual(alsoSeen, seen);
        const history = yield* broker.readAfter(UNIT, 0);
        assert.deepStrictEqual(history.lines, seen);
        const fromNow = yield* broker.readAfter(UNIT);
        assert.deepStrictEqual(fromNow.lines, []);
      }),
    ),
  );

  it.effect("replaces the previous run's attach when the generation changes, and detaches", () =>
    withBroker(
      Effect.gen(function* () {
        const broker = yield* ConsoleBroker.ConsoleBroker;
        const id = yield* container("game");
        yield* broker.attach(UNIT, id, 1);
        const lines = yield* nextLines(2);
        yield* output(id, "run one\n");
        yield* broker.attach(UNIT, id, 2);
        yield* output(id, "run two\n");
        const both = yield* Fiber.join(lines);
        assert.deepStrictEqual(texts(both), ["run one", "run two"]);
        const attached = yield* attaches;
        assert.strictEqual(attached.length, 2);
        const current = yield* broker.active(UNIT);
        assert.deepStrictEqual(current, Option.some({ containerId: id, generation: 2 }));

        yield* broker.detach(UNIT);
        const after = yield* broker.active(UNIT);
        assert.isTrue(Option.isNone(after));
        const refused = yield* Effect.flip(broker.write(UNIT, "say hi"));
        assert.strictEqual(refused._tag, "ConsoleNotAttached");
        assert.deepStrictEqual(texts((yield* broker.readAfter(UNIT, 0)).lines), [
          "run one",
          "run two",
        ]);
      }),
    ),
  );

  it.effect("keeps each run's own lines, a silent run's empty, ending each once it drained", () =>
    withBroker(
      Effect.gen(function* () {
        const broker = yield* ConsoleBroker.ConsoleBroker;
        const id = yield* container("game");
        const changes = yield* broker.runLinesChanges;
        const published = yield* changes.pipe(Stream.take(6), Stream.runCollect, Effect.forkScoped);
        const span = (generation: number) => {
          const lines = broker.runLines(UNIT, id, generation);
          return lines === undefined ? undefined : [lines.firstSeq, lines.lastSeq];
        };

        yield* broker.attach(UNIT, id, 1);
        const first = yield* nextLines(2);
        yield* output(id, "booting\nException: boom\n");
        yield* Fiber.join(first);
        assert.deepStrictEqual(span(1), [1, null]);
        // The next run starts at once: the first ends where its own stream drained.
        yield* broker.attach(UNIT, id, 2);
        assert.deepStrictEqual(span(1), [1, 2]);
        yield* broker.attach(UNIT, id, 3);
        assert.deepStrictEqual(span(2), [3, 2]);
        const third = yield* nextLines(1);
        yield* output(id, "third\n");
        yield* Fiber.join(third);
        yield* broker.detach(UNIT);
        assert.deepStrictEqual(span(3), [3, 3]);
        assert.isUndefined(span(4));

        const seen = yield* Fiber.join(published);
        assert.deepStrictEqual(
          Arr.map(seen, (lines) => [lines.generation, lines.firstSeq, lines.lastSeq]),
          [
            [1, 1, null],
            [1, 1, 2],
            [2, 3, null],
            [2, 3, 2],
            [3, 3, null],
            [3, 3, 3],
          ],
        );
      }),
    ),
  );

  it.effect("counts the newline and UTF-8 bytes before echoing a command", () =>
    withBroker(
      Effect.gen(function* () {
        const broker = yield* ConsoleBroker.ConsoleBroker;
        const control = yield* FakeEngine.FakeEngineControl;
        const id = yield* container("game");
        yield* broker.attach(UNIT, id, 1);
        const refused = yield* Effect.flip(broker.write(UNIT, "é".repeat(2048)));
        assert.include(refused.message, "4096 UTF-8 bytes");
        const seq = yield* broker.write(UNIT, "x".repeat(4095));
        assert.strictEqual(seq, 1);
        const written = yield* control.stdinOf(id);
        assert.deepStrictEqual(
          Arr.map(written, (line) => line.length),
          [4096],
        );
      }),
    ),
  );

  it.effect("writes one command line to stdin and records it in the ring", () =>
    withBroker(
      Effect.gen(function* () {
        const broker = yield* ConsoleBroker.ConsoleBroker;
        const control = yield* FakeEngine.FakeEngineControl;
        const id = yield* container("game");
        yield* broker.attach(UNIT, id, 1);
        const first = yield* broker.write(UNIT, "say hi");
        const second = yield* broker.write(UNIT, "save-all\n");
        assert.deepStrictEqual([first, second], [1, 2]);
        const stdin = yield* control.stdinOf(id);
        const sent = Arr.map(stdin, (bytes) => decoder.decode(bytes));
        assert.deepStrictEqual(sent, ["say hi\n", "save-all\n"]);
        const ring = yield* broker.readAfter(UNIT, 0);
        assert.deepStrictEqual(
          Arr.map(ring.lines, (line) => [line.stream, line.text]),
          [
            ["stdin", "say hi"],
            ["stdin", "save-all"],
          ],
        );
      }),
    ),
  );

  it.effect("masks a typed secret, and one whose parts terminal codes kept apart", () =>
    withBroker(
      Effect.gen(function* () {
        const broker = yield* ConsoleBroker.ConsoleBroker;
        const control = yield* FakeEngine.FakeEngineControl;
        const id = yield* container("game", ["s3cr3t-value"]);
        yield* broker.attach(UNIT, id, 1);
        const told: Array<string> = [];
        yield* broker.write(
          UNIT,
          "s3cr3t-value now",
          Effect.succeed((echo) => Effect.sync(() => told.push(echo))),
        );
        yield* output(id, "key s3c\u001B[Kr3t-value\n");
        yield* broker.waitForLine(UNIT, "key", { afterSeq: 0, timeoutMs: 1000 });
        const ring = yield* broker.readAfter(UNIT, 0);
        assert.deepStrictEqual(texts(ring.lines), ["[alloco_secret] now", "key [alloco_secret]"]);
        assert.deepStrictEqual(told, ["[alloco_secret] now"]);
        const stdin = yield* control.stdinOf(id);
        assert.deepStrictEqual(
          Arr.map(stdin, (bytes) => decoder.decode(bytes)),
          ["s3cr3t-value now\n"],
        );
      }),
    ),
  );

  it.effect("sends nothing to a run that ended while its sender was weighed", () =>
    withBroker(
      Effect.gen(function* () {
        const broker = yield* ConsoleBroker.ConsoleBroker;
        const control = yield* FakeEngine.FakeEngineControl;
        const id = yield* container("game");
        yield* broker.attach(UNIT, id, 1);
        const weighing = yield* Deferred.make<void>();
        const weighed = yield* Deferred.make<void>();
        const filed = yield* Ref.make(false);
        const writing = yield* broker
          .write(
            UNIT,
            "stop",
            Deferred.succeed(weighing, undefined).pipe(
              Effect.andThen(Deferred.await(weighed)),
              Effect.as(() => Ref.set(filed, true)),
            ),
          )
          .pipe(Effect.flip, Effect.forkChild);
        yield* Deferred.await(weighing);
        yield* broker.detach(UNIT);
        yield* Deferred.succeed(weighed, undefined);
        const refused = yield* Fiber.join(writing);
        const stdin = yield* control.stdinOf(id);
        const ring = yield* broker.readAfter(UNIT, 0);
        assert.strictEqual(refused._tag, "ConsoleNotAttached");
        assert.isEmpty(stdin);
        const wasFiled = yield* Ref.get(filed);
        assert.isEmpty(ring.lines);
        assert.isFalse(wasFiled);
      }),
    ),
  );

  it.effect("waits for a done line in history or live, ignoring its own commands", () =>
    withBroker(
      Effect.gen(function* () {
        const broker = yield* ConsoleBroker.ConsoleBroker;
        const id = yield* container("game");
        yield* broker.attach(UNIT, id, 1);
        const ready = yield* nextLines(1);
        yield* output(id, "[INFO] Done (2.1s)! For help\n");
        yield* Fiber.join(ready);
        const fromHistory = yield* broker.waitForLine(UNIT, ")! For help", {
          timeoutMs: 1000,
          afterSeq: 0,
        });
        assert.strictEqual(fromHistory.seq, 1);

        const echo = yield* broker.write(UNIT, "save-all");
        const saved = yield* Effect.forkChild(
          broker.waitForLine(UNIT, "save-all", { timeoutMs: 5000, afterSeq: echo }),
        );
        yield* output(id, "Saving...\nSaved the game (save-all done)\n");
        const line = yield* Fiber.join(saved);
        assert.strictEqual(line.text, "Saved the game (save-all done)");
        assert.strictEqual(line.stream, "stdout");
      }),
    ),
  );

  it.effect("times out on the test clock without claiming a match", () =>
    withBroker(
      Effect.gen(function* () {
        const broker = yield* ConsoleBroker.ConsoleBroker;
        const id = yield* container("game");
        yield* broker.attach(UNIT, id, 1);
        const waiting = yield* Effect.forkChild(
          broker.waitForLine(UNIT, "Saved", { timeoutMs: 30_000 }).pipe(Effect.flip),
        );
        yield* TestClock.adjust("29 seconds");
        yield* output(id, "still saving\n");
        yield* TestClock.adjust("1 second");
        const timedOut = yield* Fiber.join(waiting);
        assert.strictEqual(timedOut._tag, "ConsoleWaitTimeout");
        assert.include(timedOut.message, '"Saved"');
      }),
    ),
  );

  it.effect("releases its attach when its scope closes; the next broker picks up the ring", () =>
    Effect.gen(function* () {
      const dir = yield* tempDir;
      const engine = yield* Layer.build(FakeEngine.layer());
      const id = yield* Effect.provideContext(container("game"), engine);
      const run = (text: string, generation: number) =>
        Effect.scoped(
          Effect.gen(function* () {
            const broker = yield* brokerOn(dir, engine);
            const context = Context.merge(engine, broker);
            return yield* Effect.provideContext(
              Effect.gen(function* () {
                const broker = yield* ConsoleBroker.ConsoleBroker;
                yield* broker.attach(UNIT, id, generation);
                const lines = yield* nextLines(1);
                yield* output(id, `${text}\n`);
                return yield* Fiber.join(lines);
              }),
              context,
            );
          }),
        );
      const first = yield* run("first boot", 1);
      assert.deepStrictEqual(seqs(first), [1]);
      const second = yield* run("second boot", 2);
      assert.deepStrictEqual(texts(second), ["second boot"]);
      assert.deepStrictEqual(seqs(second), [2]);
    }),
  );

  it.effect("keeps a last line without its newline when the attach ends", () =>
    Effect.gen(function* () {
      const dir = yield* tempDir;
      const base = yield* Layer.build(FakeEngine.layer());
      const ending = yield* endingAttach(base, () => ["whole\npart", "ial"]);
      const broker = yield* brokerOn(dir, ending.context);
      yield* Effect.provideContext(
        Effect.gen(function* () {
          const consoles = yield* ConsoleBroker.ConsoleBroker;
          const id = yield* container("game");
          const live = yield* nextLines(2);
          yield* consoles.attach(UNIT, id, 1);
          const seen = yield* Fiber.join(live);
          assert.deepStrictEqual(texts(seen), ["whole", "partial"]);
          const history = yield* consoles.readAfter(UNIT, 0);
          assert.deepStrictEqual(texts(history.lines), ["whole", "partial"]);
        }),
        Context.merge(ending.context, broker),
      );
    }),
  );

  it.effect("releases an attach whose stream ended, and attaches the same run afresh", () =>
    Effect.gen(function* () {
      const dir = yield* tempDir;
      const base = yield* Layer.build(FakeEngine.layer());
      const ending = yield* endingAttach(base, (n) => [`boot ${n}\n`]);
      const broker = yield* brokerOn(dir, ending.context);
      yield* Effect.provideContext(
        Effect.gen(function* () {
          const consoles = yield* ConsoleBroker.ConsoleBroker;
          const id = yield* container("game");
          yield* consoles.attach(UNIT, id, 1);
          yield* Deferred.await(ending.released);
          const after = yield* consoles.active(UNIT);
          assert.isTrue(Option.isNone(after));
          const refused = yield* Effect.flip(consoles.write(UNIT, "say hi"));
          assert.strictEqual(refused._tag, "ConsoleNotAttached");

          const live = yield* nextLines(1);
          yield* consoles.attach(UNIT, id, 1);
          const again = yield* Fiber.join(live);
          assert.deepStrictEqual(texts(again), ["boot 2"]);
          const opened = yield* Ref.get(ending.attaches);
          assert.strictEqual(opened, 2);
        }),
        Context.merge(ending.context, broker),
      );
    }),
  );

  it.effect("writes off the unit's lock, and gives up on a stdin the server never reads", () =>
    Effect.gen(function* () {
      const dir = yield* tempDir;
      const base = yield* Layer.build(FakeEngine.layer());
      const engine = Context.get(base, Engine);
      const stalled = Context.add(
        base,
        Engine,
        Engine.of({
          ...engine,
          attach: (id) =>
            Effect.map(engine.attach(id), (session) => ({ ...session, write: () => Effect.never })),
        }),
      );
      const broker = yield* brokerOn(dir, stalled);
      yield* Effect.provideContext(
        Effect.gen(function* () {
          const consoles = yield* ConsoleBroker.ConsoleBroker;
          const id = yield* container("game");
          yield* consoles.attach(UNIT, id, 1);
          const echoed = yield* nextLines(1);
          const writing = yield* consoles
            .write(UNIT, "save-all")
            .pipe(Effect.flip, Effect.forkChild);
          yield* Fiber.join(echoed);

          yield* consoles.attach(UNIT, id, 2);
          const current = yield* consoles.active(UNIT);
          assert.deepStrictEqual(current, Option.some({ containerId: id, generation: 2 }));
          yield* consoles.detach(UNIT);

          yield* TestClock.adjust("10 seconds");
          const failed = yield* Fiber.join(writing);
          assert.strictEqual(failed._tag, "ConsoleWriteFailed");
          assert.include(failed.message, "did not read its stdin within 10s");
        }),
        Context.merge(stalled, broker),
      );
    }),
  );

  it.effect("finds a done line the live fan-out dropped in a burst, reading the ring", () =>
    Effect.gen(function* () {
      const dir = yield* tempDir;
      const engine = yield* Layer.build(FakeEngine.layer());
      const broker = yield* brokerOn(dir, engine, { fanOutCapacity: 2 });
      yield* Effect.provideContext(
        Effect.gen(function* () {
          const consoles = yield* ConsoleBroker.ConsoleBroker;
          const id = yield* container("game");
          yield* consoles.attach(UNIT, id, 1);
          const waiting = yield* Effect.forkChild(
            consoles.waitForLine(UNIT, "Done", { timeoutMs: 5000, afterSeq: 0 }),
          );
          yield* listening(1);
          yield* output(id, "a\nb\nDone (1.0s)!\nc\nd\ne\nf\n");
          const line = yield* Fiber.join(waiting);
          assert.deepStrictEqual([line.seq, line.text], [3, "Done (1.0s)!"]);
        }),
        Context.merge(engine, broker),
      );
    }),
  );

  /**
   * A burst the ring cannot persist, past what the fan-out holds: the waiter matches the live
   * line itself. `refuse` makes the segment refuse appends and still read, as a full disk does.
   */
  const burstOutranRing = Effect.fn("burstOutranRing")(function* <E, R>(
    refuse: (segment: string) => Effect.Effect<void, E, R>,
  ) {
    const dir = yield* tempDir;
    const engine = yield* Layer.build(FakeEngine.layer());
    const broker = yield* brokerOn(dir, engine, { fanOutCapacity: 2 });
    yield* Effect.provideContext(
      Effect.gen(function* () {
        const consoles = yield* ConsoleBroker.ConsoleBroker;
        const id = yield* container("game");
        yield* consoles.attach(UNIT, id, 1);
        const booted = yield* nextLines(1);
        yield* output(id, "booting\n");
        yield* Fiber.join(booted);
        // The disk refuses the burst: its lines are numbered and fanned out, never persisted.
        const [segment] = yield* segmentsOf(dir);
        yield* refuse(`${dir}/${UNIT}/${segment ?? ""}`);
        const waiting = yield* Effect.forkChild(
          consoles.waitForLine(UNIT, "Done", { timeoutMs: 5000, afterSeq: 0 }),
        );
        yield* listening(1);
        // More than the fan-out holds: the waiter sees a gap before the line it waits for.
        yield* output(id, "a\nb\nc\nd\nDone (1.0s)!\n");
        const line = yield* Fiber.join(waiting);
        assert.deepStrictEqual([line.seq, line.text], [6, "Done (1.0s)!"]);
        const page = yield* consoles.readAfter(UNIT, 0);
        assert.deepStrictEqual(texts(page.lines), ["booting"]);
      }),
      Context.merge(engine, broker),
    );
  });

  it.effect(
    "matches the live line itself where a burst outran a ring that missed it (unprivileged: a read-only mode)",
    () =>
      burstOutranRing((segment) =>
        Effect.flatMap(FileSystem.FileSystem, (fs) => fs.chmod(segment, 0o400)),
      ),
    { tags: ["unprivileged"] },
  );

  it.effect(
    "matches the live line itself where a burst outran a ring that missed it (root: an immutable segment)",
    () =>
      burstOutranRing((segment) =>
        Effect.acquireRelease(
          Effect.sync(() => NodeChildProcess.execFileSync("chattr", ["+i", segment])),
          () => Effect.sync(() => NodeChildProcess.execFileSync("chattr", ["-i", segment])),
        ),
      ),
    { tags: ["root"] },
  );

  it.effect("streams live lines and delivers commands when the console disk is unusable", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* tempDir;
      yield* fs.writeFileString(`${dir}/not-a-directory`, "");
      const engine = yield* Layer.build(FakeEngine.layer());
      const broker = yield* brokerOn(`${dir}/not-a-directory`, engine);
      yield* Effect.provideContext(
        Effect.gen(function* () {
          const consoles = yield* ConsoleBroker.ConsoleBroker;
          const control = yield* FakeEngine.FakeEngineControl;
          const id = yield* container("game");
          yield* consoles.attach(UNIT, id, 1);
          const streamed = yield* nextLines(1);
          yield* output(id, "still streaming\n");
          const first = yield* Fiber.join(streamed);
          assert.deepStrictEqual(texts(first), ["still streaming"]);
          const echoed = yield* nextLines(1);
          const sent = yield* consoles.write(UNIT, "save-all");
          const echo = yield* Fiber.join(echoed);
          assert.deepStrictEqual(texts(echo), ["save-all"]);
          assert.strictEqual(sent, 2);
          const stdin = yield* control.stdinOf(id);
          assert.deepStrictEqual(
            Arr.map(stdin, (bytes) => decoder.decode(bytes)),
            ["save-all\n"],
          );
          const history = yield* Effect.flip(consoles.readAfter(UNIT, 0));
          assert.strictEqual(history._tag, "ConsoleRingError");
        }),
        Context.merge(engine, broker),
      );
    }),
  );

  it.effect("retries an attach cleanly when a concurrent detach evicts the unit's state", () =>
    Effect.gen(function* () {
      const dir = yield* tempDir;
      const base = yield* Layer.build(FakeEngine.layer());
      const realEngine = Context.get(base, Engine);
      const closing = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      let firstAttach = true;
      const pausedEngine = Engine.of({
        ...realEngine,
        attach: (id) =>
          Effect.flatMap(realEngine.attach(id), (session) => {
            if (!firstAttach) return Effect.succeed(session);
            firstAttach = false;
            return Effect.as(
              Effect.addFinalizer(() =>
                Effect.andThen(Deferred.succeed(closing, undefined), Deferred.await(release)),
              ),
              session,
            );
          }),
      });
      const engine = Context.add(base, Engine, pausedEngine);
      const broker = yield* brokerOn(dir, engine);
      yield* Effect.provideContext(
        Effect.gen(function* () {
          const consoles = yield* ConsoleBroker.ConsoleBroker;
          const first = yield* container("game-1");
          const second = yield* container("game-2");
          yield* consoles.attach(UNIT, first, 1);

          const detaching = yield* Effect.forkChild(consoles.detach(UNIT));
          yield* Deferred.await(closing);
          const reattaching = yield* Effect.forkChild(consoles.attach(UNIT, second, 2));
          yield* Effect.repeat(Effect.yieldNow, { times: 5 });
          yield* Deferred.succeed(release, undefined);

          yield* Fiber.join(detaching);
          yield* Fiber.join(reattaching);
          const current = yield* consoles.active(UNIT);
          assert.deepStrictEqual(Option.getOrUndefined(current), {
            containerId: second,
            generation: 2,
          });
        }),
        Context.merge(engine, broker),
      );
    }),
  );
});
