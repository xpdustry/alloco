import * as NodeChildProcess from "node:child_process";

import { Ownership, TestTerminal } from "@alloco/contract";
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
import * as TestClock from "effect/testing/TestClock";

import { Engine } from "#engine/Engine.ts";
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

const appendEach = (
  ring: Effect.Success<ReturnType<typeof ringIn>>,
  lines: ReadonlyArray<string>,
) => Effect.forEach(lines, (text) => ring.append(UNIT, [draft(text)]), { concurrency: 1 });

const numbered = (prefix: string, count: number, from = 1) =>
  Arr.makeBy(count, (n) => `${prefix} ${n + from}`);

describe("runtime/console/Lines", () => {
  it("frames UTF-8 lines byte by byte, and keeps only text and styles of hostile ones", () => {
    const raw = Arr.map(TestTerminal.HOSTILE_LINES, (line) => `${line.raw}\r\n`).join("");
    const framer = Lines.framer();
    const lines = Arr.flatMap(
      [...encoder.encode(`${raw}héllo ✓\n\u001b]0;pwned\u0007tail\u001b[3`)],
      (byte) => framer.push(Uint8Array.of(byte)),
    );
    const kept = Arr.map(TestTerminal.HOSTILE_LINES, (line) => line.kept);
    assert.deepStrictEqual(lines, [...kept, "héllo ✓"]);
    assert.isFalse(lines.some(TestTerminal.obeyable));
    assert.deepStrictEqual(framer.flush(), ["tail"]);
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
    assert.strictEqual(lines.join(""), long);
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
      const kept = yield* ring.oldestKept(UNIT);
      assert.strictEqual(kept?.seq, 31, "nothing of the range is left");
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

  it.effect("ages out idle rings, and removes the rings of units that are gone", () =>
    Effect.gen(function* () {
      const root = yield* tempDir;
      const fs = yield* FileSystem.FileSystem;
      const ring = yield* ringIn(`${root}/rings`, { segmentBytes: 128 });
      const none = yield* ring.sweep(Effect.succeed(new Set<string>()));
      assert.strictEqual(none, 0);
      for (const unitId of [UNIT, "unt_deleted"]) {
        yield* ring.append(unitId, Arr.map(numbered("line", 20), draft));
      }
      yield* TestClock.adjust("8 days");
      // A server made after the rings were listed is missing from the servers read before it.
      const live = Effect.as(ring.append("unt_new", [draft("first")]), new Set([UNIT]));
      const removed = yield* ring.sweep(live);
      assert.strictEqual(removed, 1);
      const left = yield* fs.readDirectory(`${root}/rings`);
      assert.sameMembers(left, [UNIT, "unt_new"]);
      const [segment = "", ...others] = yield* segmentsOf(`${root}/rings`);
      const { size } = yield* fs.stat(`${root}/rings/${UNIT}/${segment}`);
      assert.deepStrictEqual([Number(size), others], [0, []]);
      const next = yield* ring.append(UNIT, [draft("back")]);
      assert.deepStrictEqual(seqs(next.lines), [21]);
    }),
  );
});

/** A broker over a fake engine with one running container, whose attaches `wrap` may change. */
const scene = Effect.fn("scene")(function* (
  options: Partial<ConsoleBroker.Options> & {
    readonly secrets?: ReadonlyArray<string>;
    readonly wrap?: (engine: Engine["Service"]) => Partial<Engine["Service"]>;
  } = {},
) {
  const { secrets = [], wrap = () => ({}), ...rest } = options;
  const consoleDir = options.consoleDir ?? (yield* tempDir);
  const fake = yield* Layer.build(FakeEngine.layer());
  const control = Context.get(fake, FakeEngine.FakeEngineControl);
  const real = Context.get(fake, Engine);
  yield* control.addImage(IMAGE);
  const id = yield* real.createContainer({
    name: "game",
    kind: "server",
    image: IMAGE,
    user: { uid: Ownership.containerUid(1000), gid: Ownership.containerGid(1000) },
    resources: { cpuMillis: 1000, memoryBytes: 512 * 1024 * 1024 },
    network: { mode: "none" },
    console: true,
    alsoSecret: Arr.map(secrets, (secret) => Redacted.make(secret)),
  });
  yield* real.startContainer(id);
  const engine = Layer.succeed(Engine, Engine.of({ ...real, ...wrap(real) }));
  const open = ConsoleBroker.layer({ ...rest, consoleDir }).pipe(
    Layer.provide(engine),
    Layer.build,
  );
  const context = yield* open;
  const broker = Context.get(context, ConsoleBroker.ConsoleBroker);
  return {
    broker,
    control,
    id,
    dir: consoleDir,
    say: (text: string, stream: "stdout" | "stderr" = "stdout") =>
      control.writeOutput(id, { stream, chunk: encoder.encode(text) }),
    stdin: Effect.map(
      control.stdinOf(id),
      Arr.map((bytes) => decoder.decode(bytes)),
    ),
    /** The unit's next `n` live lines, subscribed before this returns. */
    nextLines: Effect.fn("nextLines")(function* (n: number) {
      const live = yield* broker.subscribe(UNIT);
      return yield* live.pipe(Stream.take(n), Stream.runCollect, Effect.forkScoped);
    }),
    history: Effect.map(broker.readAfter(UNIT, 0), ({ lines }) => lines),
  };
});

layer(BunFileSystem.layer, { buildPerTest: true })("runtime/console/ConsoleBroker", (it) => {
  it.effect("attaches once per run and hands every line to the ring and each subscriber", () =>
    Effect.gen(function* () {
      const { broker, control, id, say, nextLines, history } = yield* scene();
      const first = yield* nextLines(3);
      const second = yield* nextLines(3);
      yield* broker.attach(UNIT, id, 1);
      yield* broker.attach(UNIT, id, 1);
      const calls = yield* control.calls;
      assert.strictEqual(Arr.filter(calls, (call) => call === "attach").length, 1);
      yield* say("Starting\nLoading wor");
      yield* say("ld\n");
      yield* say("warning: slow\n", "stderr");
      const seen = yield* Fiber.join(first);
      assert.deepStrictEqual(
        Arr.map(seen, ({ seq, stream, text }) => [seq, stream, text]),
        [
          [1, "stdout", "Starting"],
          [2, "stdout", "Loading world"],
          [3, "stderr", "warning: slow"],
        ],
      );
      const also = yield* Effect.all([Fiber.join(second), history], { concurrency: 1 });
      assert.deepStrictEqual(also, [seen, seen]);
      const { lines, lastSeq } = yield* broker.readAfter(UNIT);
      assert.deepStrictEqual([lines, lastSeq], [[], 3]);
    }),
  );

  it.effect("keeps each run's own lines, a silent run's empty, ending each once it drained", () =>
    Effect.gen(function* () {
      const { broker, id, say, nextLines, history } = yield* scene();
      const changes = yield* broker.runLinesChanges;
      const published = yield* changes.pipe(Stream.take(6), Stream.runCollect, Effect.forkScoped);
      const lines = yield* nextLines(3);
      yield* broker.attach(UNIT, id, 1);
      const first = yield* nextLines(2);
      yield* say("booting\nException: boom\n");
      yield* Fiber.join(first);
      // The next run starts at once: the first ends where its own stream drained.
      yield* broker.attach(UNIT, id, 2);
      yield* broker.attach(UNIT, id, 3);
      const current = yield* broker.active(UNIT);
      assert.deepStrictEqual(current, Option.some({ containerId: id, generation: 3 }));
      yield* say("third\n");
      const seen = yield* Fiber.join(lines);
      assert.deepStrictEqual(texts(seen), ["booting", "Exception: boom", "third"]);
      yield* broker.detach(UNIT);
      const ended = yield* broker.active(UNIT);
      assert.isTrue(Option.isNone(ended));
      const refused = yield* Effect.flip(broker.write(UNIT, "say hi"));
      assert.strictEqual(refused._tag, "ConsoleNotAttached");
      const kept = yield* history;
      assert.deepStrictEqual(kept, seen);

      const runs = yield* Fiber.join(published);
      assert.deepStrictEqual(
        Arr.map(runs, (run) => [run.generation, run.firstSeq, run.lastSeq]),
        [
          [1, 1, null],
          [1, 1, 2],
          [2, 3, null],
          [2, 3, 2],
          [3, 3, null],
          [3, 3, 3],
        ],
      );
      assert.deepStrictEqual(broker.runLines(UNIT, id, 3), runs.at(-1));
      assert.isUndefined(broker.runLines(UNIT, id, 4));
    }),
  );

  it.effect(
    "writes whole commands of at most 4096 bytes to stdin, and their echo to the ring",
    () =>
      Effect.gen(function* () {
        const { broker, id, stdin, history } = yield* scene();
        yield* broker.attach(UNIT, id, 1);
        const refused = yield* Effect.flip(broker.write(UNIT, "é".repeat(2048)));
        assert.include(refused.message, "4096 UTF-8 bytes");
        const longest = "x".repeat(4095);
        const first = yield* broker.write(UNIT, longest);
        const second = yield* broker.write(UNIT, "save-all\n");
        assert.deepStrictEqual([first, second], [1, 2]);
        const sent = yield* stdin;
        assert.deepStrictEqual(sent, [`${longest}\n`, "save-all\n"]);
        const echoes = yield* history;
        assert.deepStrictEqual(texts(echoes), [longest, "save-all"]);
      }),
  );

  it.effect("masks a typed secret, and one whose parts terminal codes kept apart", () =>
    Effect.gen(function* () {
      const { broker, id, say, stdin, history } = yield* scene({ secrets: ["s3cr3t-value"] });
      yield* broker.attach(UNIT, id, 1);
      const told: Array<string> = [];
      const tell = Effect.succeed((echo: string) => Effect.sync(() => told.push(echo)));
      yield* broker.write(UNIT, "s3cr3t-value now", tell);
      yield* say("key s3c\u001B[Kr3t-value\n");
      yield* broker.waitForLine(UNIT, "key", { afterSeq: 0, timeoutMs: 1000 });
      const kept = yield* history;
      assert.deepStrictEqual(texts(kept), ["[alloco_secret] now", "key [alloco_secret]"]);
      assert.deepStrictEqual(told, ["[alloco_secret] now"]);
      const sent = yield* stdin;
      assert.deepStrictEqual(sent, ["s3cr3t-value now\n"]);
    }),
  );

  it.effect("sends nothing to a run that ended while its sender was weighed", () =>
    Effect.gen(function* () {
      const { broker, id, stdin, history } = yield* scene();
      yield* broker.attach(UNIT, id, 1);
      let isFiled = false;
      const weighing = yield* Deferred.make<void>();
      const weighed = yield* Deferred.make<void>();
      const file = () =>
        Effect.sync(() => {
          isFiled = true;
        });
      const weigh = Deferred.succeed(weighing, undefined).pipe(
        Effect.andThen(Deferred.await(weighed)),
        Effect.as(file),
      );
      const writing = yield* Effect.forkChild(Effect.flip(broker.write(UNIT, "stop", weigh)));
      yield* Deferred.await(weighing);
      yield* broker.detach(UNIT);
      yield* Deferred.succeed(weighed, undefined);
      const refused = yield* Fiber.join(writing);
      assert.strictEqual(refused._tag, "ConsoleNotAttached");
      const [sent, kept] = yield* Effect.all([stdin, history], { concurrency: 1 });
      assert.deepStrictEqual([sent, kept, isFiled], [[], [], false]);
    }),
  );

  it.effect("waits for a line of output in history or live, never for its own command", () =>
    Effect.gen(function* () {
      const { broker, id, say, nextLines } = yield* scene();
      yield* broker.attach(UNIT, id, 1);
      const ready = yield* nextLines(1);
      yield* say("[INFO] Done (2.1s)! For help\n");
      yield* Fiber.join(ready);
      const past = yield* broker.waitForLine(UNIT, ")! For", { timeoutMs: 1000, afterSeq: 0 });
      assert.strictEqual(past.seq, 1);
      yield* broker.write(UNIT, "save-all");
      const saved = yield* Effect.forkChild(
        broker.waitForLine(UNIT, "save-all", { timeoutMs: 5000, afterSeq: 1 }),
      );
      yield* say("Saving...\nSaved the game (save-all done)\n");
      const line = yield* Fiber.join(saved);
      assert.strictEqual(line.text, "Saved the game (save-all done)");
      const waiting = yield* Effect.forkChild(
        Effect.flip(broker.waitForLine(UNIT, "Saved", { timeoutMs: 30_000 })),
      );
      yield* TestClock.adjust("30 seconds");
      const timedOut = yield* Fiber.join(waiting);
      assert.include(timedOut.message, 'contained "Saved" within 30000 ms');
    }),
  );

  it.effect("goes on in the ring of an earlier broker, which released its attach", () =>
    Effect.gen(function* () {
      const consoleDir = yield* tempDir;
      const boot = Effect.scoped(
        Effect.gen(function* () {
          const { broker, id, say, nextLines } = yield* scene({ consoleDir });
          yield* broker.attach(UNIT, id, 1);
          const lines = yield* nextLines(1);
          yield* say("booted\n");
          return yield* Fiber.join(lines);
        }),
      );
      const boots = yield* Effect.replicateEffect(boot, 2, { concurrency: 1 });
      assert.deepStrictEqual(Arr.map(boots, seqs), [[1], [2]]);
    }),
  );

  it.effect("releases an attach whose stream ended, and attaches the same run afresh", () =>
    Effect.gen(function* () {
      let attaches = 0;
      const released = yield* Deferred.make<void>();
      const { broker, id, nextLines } = yield* scene({
        wrap: () => ({
          attach: Effect.fn("endingAttach")(function* () {
            attaches += 1;
            yield* Effect.addFinalizer(() => Deferred.succeed(released, undefined));
            const chunks = Arr.map([`boot ${attaches}\npart`, "ial"], (text) => ({
              stream: "stdout" as const,
              chunk: Masking.encode(Masking.ownText(text)),
            }));
            return { output: Stream.fromIterable(chunks), write: () => Effect.void };
          }),
        }),
      });
      yield* broker.attach(UNIT, id, 1);
      yield* Deferred.await(released);
      const after = yield* broker.active(UNIT);
      assert.isTrue(Option.isNone(after));
      const live = yield* nextLines(2);
      yield* broker.attach(UNIT, id, 1);
      const again = yield* Fiber.join(live);
      assert.deepStrictEqual(texts(again), ["boot 2", "partial"]);
    }),
  );

  it.effect("lets a run change while a write waits, and gives up on a stdin nobody reads", () =>
    Effect.gen(function* () {
      const { broker, id, nextLines } = yield* scene({
        wrap: (engine) => ({
          attach: (container) =>
            Effect.map(engine.attach(container), (session) => ({
              ...session,
              write: () => Effect.never,
            })),
        }),
      });
      yield* broker.attach(UNIT, id, 1);
      const echoed = yield* nextLines(1);
      const writing = yield* Effect.forkChild(Effect.flip(broker.write(UNIT, "save-all")));
      yield* Fiber.join(echoed);
      yield* broker.attach(UNIT, id, 2);
      const current = yield* broker.active(UNIT);
      assert.deepStrictEqual(current, Option.some({ containerId: id, generation: 2 }));
      yield* TestClock.adjust("10 seconds");
      const failed = yield* Fiber.join(writing);
      assert.include(failed.message, "did not read its stdin within 10s");
    }),
  );

  /** A burst past what the fan-out holds, on a disk that `refuse` stops from taking more lines. */
  const burst = Effect.fn("burst")(function* <E, R>(
    refuse: (segment: string) => Effect.Effect<void, E, R>,
  ) {
    const { broker, dir, id, say, nextLines, history } = yield* scene({ fanOutCapacity: 2 });
    yield* broker.attach(UNIT, id, 1);
    const booted = yield* nextLines(1);
    yield* say("booting\n");
    yield* Fiber.join(booted);
    const [segment = ""] = yield* segmentsOf(dir);
    yield* refuse(`${dir}/${UNIT}/${segment}`);
    const find = (text: string) =>
      Effect.forkChild(broker.waitForLine(UNIT, text, { timeoutMs: 5000, afterSeq: 0 }), {
        startImmediately: true,
      });
    const early = yield* find("Done early");
    const last = yield* find("Done last");
    yield* say("a\nDone early\nb\nc\nDone last\n");
    const kept = yield* Effect.map(Fiber.join(last), ({ seq }) => seq);
    assert.strictEqual(kept, 6);
    return { early, history };
  });

  it.effect("finds a line that a burst pushed out of the live ones in the ring", () =>
    Effect.gen(function* () {
      const { early } = yield* burst(() => Effect.void);
      const { seq } = yield* Fiber.join(early);
      assert.strictEqual(seq, 3);
    }),
  );

  const missesRing = Effect.fn("missesRing")(function* <E, R>(
    refuse: (segment: string) => Effect.Effect<void, E, R>,
  ) {
    const { history } = yield* burst(refuse);
    const kept = yield* history;
    assert.deepStrictEqual(texts(kept), ["booting"]);
  });

  it.effect(
    "finds a live line that the ring missed (unprivileged: a read-only mode)",
    () =>
      missesRing((segment) =>
        Effect.flatMap(FileSystem.FileSystem, (fs) => fs.chmod(segment, 0o400)),
      ),
    { tags: ["unprivileged"] },
  );

  it.effect(
    "finds a live line that the ring missed (root: an immutable segment)",
    () =>
      missesRing((segment) =>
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
      const consoleDir = `${yield* tempDir}/not-a-directory`;
      yield* fs.writeFileString(consoleDir, "");
      const { broker, id, say, stdin, nextLines, history } = yield* scene({ consoleDir });
      yield* broker.attach(UNIT, id, 1);
      const live = yield* nextLines(2);
      yield* say("still streaming\n");
      yield* broker.awaitAttached(UNIT, 1000);
      yield* broker.write(UNIT, "save-all");
      const seen = yield* Fiber.join(live);
      assert.sameMembers(texts(seen), ["still streaming", "save-all"]);
      const sent = yield* stdin;
      assert.deepStrictEqual(sent, ["save-all\n"]);
      const unread = yield* Effect.flip(history);
      assert.strictEqual(unread._tag, "ConsoleRingError");
    }),
  );
});
