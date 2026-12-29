import { FileMode, Ids, Ownership } from "@alloco/contract";
import { assert } from "@effect/vitest";
import * as Arr from "effect/Array";
import type * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as Policy from "./ContainerPolicy.ts";
import { Engine } from "./Engine.ts";
import type { EngineFailure } from "./EngineErrors.ts";
import type {
  ContainerId,
  ContainerInspect,
  EngineEvent,
  EngineShape,
  OutputChunk,
  RuntimeContainer,
} from "./EngineTypes.ts";
import { Label, type Labels } from "./Labels.ts";
import { backendSpec, preparedMount } from "./VolumePresence.ts";

/** What a case needs beside the engine under test, which only its backend can do. */
export interface Subject {
  readonly image: string;
  /** An image the engine holds besides `image`: Alpine's files with `git` installed. */
  readonly otherImage: string;
  readonly prefix: string;
  /** What the processes of `PROGRAM` do. */
  readonly processes: {
    /** Waits until PID 1 installs its signal trap; Linux drops unhandled signals to PID 1. */
    readonly ready: (id: ContainerId) => Effect.Effect<void>;
    readonly exit: (id: ContainerId, code: number) => Effect.Effect<void>;
    readonly ignoreTerm: (id: ContainerId) => Effect.Effect<void>;
    readonly print: (
      id: ContainerId,
      stream: OutputChunk["stream"],
      text: string,
    ) => Effect.Effect<void>;
    readonly exhaustMemory: (id: ContainerId) => Effect.Effect<void>;
  };
  readonly observe: {
    /** The output kept for `id`; `null` when there is none. */
    readonly storedLog: (id: ContainerId) => Effect.Effect<string | null>;
    /** A host file as this process sees it; `null` when there is none. */
    readonly hostFile: (path: string) => Effect.Effect<{
      readonly uid: number;
      readonly gid: number;
      readonly text: string;
    } | null>;
  };
  readonly fixtures: {
    /** A registry that counts what it is asked, at `host` (`host:port`), for the scope. */
    readonly registry: Effect.Effect<
      { readonly host: string; readonly requests: Effect.Effect<number> },
      never,
      Scope.Scope
    >;
    /** An image of `image`'s files that declares `config`, by a reference the engine holds. */
    readonly imageWith: (config: {
      readonly volumes?: ReadonlyArray<string>;
      readonly stopSignal?: string;
    }) => Effect.Effect<string>;
    /** A running container the engine under test did not make, carrying `labels`. */
    readonly foreignContainer: (name: string, labels: Labels) => Effect.Effect<ContainerId>;
    /** A directory anyone may write, seen at one path by this process and by containers. */
    readonly hostDir: Effect.Effect<string, never, Scope.Scope>;
  };
}

export const CONTROL_FILE = "/tmp/conformance";
// How `PROGRAM` says which signal stopped it.
const USR1_EXIT = 110;
const USR2_EXIT = 112;

const PROGRAM = `trap 'exit 143' TERM
trap 'exit ${USR1_EXIT}' USR1
trap 'exit ${USR2_EXIT}' USR2
while :; do
  if [ -e ${CONTROL_FILE} ]; then
    read -r verb arg < ${CONTROL_FILE}
    case "$verb" in
      ready) ;;
      exit) rm -f ${CONTROL_FILE}; exit "$arg" ;;
      ignore) trap '' TERM ;;
      stdout) echo "$arg" ;;
      stderr) echo "$arg" >&2 ;;
      hog) hog=$(head -c 268435456 /dev/zero | tr '\\0' a) ;;
    esac
    # Taken only once acted on: a teller returns when the file is gone.
    rm -f ${CONTROL_FILE}
  fi
  sleep 0.05
done`;

const MiB = 1024 * 1024;
const TERM_EXIT = 143;
const KILL_EXIT = 137;
const PATIENCE = "30 seconds";
const SECRET = "conformance-secret-6c1f";
const VOLUME = Ids.VolumeId.make("vol_01jz0000000000000000000000");
const ROOT = { uid: Ownership.containerUid(0), gid: Ownership.containerGid(0) };

type ServerSpec = Extract<RuntimeContainer, { readonly kind: "server" }>;
type CaseError = EngineFailure | Cause.TimeoutError;

/** One case's engine and names. */
const kitOf = (subject: Subject, engine: EngineShape, scope: string) => {
  const { processes } = subject;
  const nameOf = (name: string) => `${subject.prefix}-${scope}-${name}`;
  const labels: Labels = { [Label.unit]: `${subject.prefix}-${scope}` };

  const specOf = (name: string, options: Partial<ServerSpec> = {}): ServerSpec => ({
    name: nameOf(name),
    kind: "server",
    labels,
    image: subject.image,
    user: { uid: Ownership.containerUid(1000), gid: Ownership.containerGid(1000) },
    entrypoint: ["sh", "-c", PROGRAM],
    resources: { cpuMillis: 250, memoryBytes: 64 * MiB },
    network: { mode: "none" },
    ...options,
  });
  const create = (name: string, options?: Partial<ServerSpec>) =>
    engine.createContainer(specOf(name, options));
  const start = (id: ContainerId) => Effect.andThen(engine.startContainer(id), processes.ready(id));
  const running = (name: string, options?: Partial<ServerSpec>) =>
    Effect.tap(create(name, options), start);
  const stateIs = Effect.fnUntraced(function* (
    id: ContainerId,
    expected: Partial<ContainerInspect["state"]>,
  ) {
    const { state } = yield* engine.inspectContainer(id);
    assert.include(state, expected);
    return state;
  });
  const exitOf = (id: ContainerId) =>
    Effect.map(engine.waitContainer(id).pipe(Effect.timeout(PATIENCE)), ({ exitCode }) => exitCode);

  /** The events of `id` until `last`, as `action`, `kill:<signal>` or `die:<exit code>`. */
  const recorded = Effect.fnUntraced(function* (last: string) {
    const stream = yield* engine.events({ type: ["container"], labels });
    return yield* stream.pipe(
      Stream.takeUntil(({ action }) => action === last),
      Stream.runCollect,
      Effect.timeout(PATIENCE),
      Effect.forkScoped({ startImmediately: true }),
    );
  });

  /** `script` run by `sh` in `id` to its end. */
  const shell = Effect.fnUntraced(function* (id: ContainerId, script: string) {
    const session = yield* engine.exec(id, { cmd: ["sh", "-c", script] });
    const chunks = yield* Stream.runCollect(session.output).pipe(Effect.timeout(PATIENCE));
    // The output can end a moment before the engine records the exit.
    const { exitCode } = yield* session.inspect.pipe(
      Effect.repeat({
        until: (each) => each.exitCode !== null,
        schedule: Schedule.spaced("50 millis"),
      }),
      Effect.timeout(PATIENCE),
    );
    return { stdout: textOn(chunks, "stdout"), stderr: textOn(chunks, "stderr"), exitCode };
  }, Effect.scoped);

  const volume = { name: nameOf("volume"), kind: "volume" } as const;
  const createVolume = (device?: string) =>
    engine.createVolume({
      ...volume,
      labels: { ...labels, [Label.volume]: VOLUME },
      ...(device === undefined ? {} : { device }),
    });
  const mounted = preparedMount(engine, {
    volumeId: VOLUME,
    target: "/data",
    readOnly: false,
    preparation: { engineVolume: volume.name, handOver: true, permissions: "skipped" },
  }).pipe(Effect.orDie);

  return {
    ...subject,
    engine,
    labels,
    nameOf,
    specOf,
    create,
    start,
    running,
    stateIs,
    exitOf,
    recorded,
    shell,
    volume,
    createVolume,
    mounted,
  };
};
type Kit = ReturnType<typeof kitOf>;

const refused = <A, R>(
  what: string,
  call: Effect.Effect<A, EngineFailure, R>,
  expected: Partial<Record<string, unknown>> & { readonly _tag: EngineFailure["_tag"] },
) =>
  Effect.match(call, {
    onFailure: (error) => assert.include(error, expected, `${what}: ${error.message}`),
    onSuccess: () => assert.fail(`${what}: the engine accepted it`),
  });

/** The container with this ID is not there for any call. */
const isUnknown = ({ engine }: Kit, id: ContainerId, what: string) => {
  const calls: Readonly<Record<string, Effect.Effect<unknown, EngineFailure>>> = {
    inspect: engine.inspectContainer(id),
    start: engine.startContainer(id),
    stop: engine.stopContainer(id),
    kill: engine.killContainer(id),
    pause: engine.pauseContainer(id),
    unpause: engine.unpauseContainer(id),
    update: engine.updateContainer(id, { cpuMillis: 250, memoryBytes: 64 * MiB }),
    remove: engine.removeContainer(id),
    "remove --force": engine.removeContainer(id, { force: true }),
    wait: engine.waitContainer(id),
    stats: engine.stats(id),
    logs: Stream.runDrain(engine.logs(id)),
    // A session opened would run in, or read from, a container that is not ours.
    attach: Effect.scoped(engine.attach(id)),
    exec: Effect.scoped(engine.exec(id, { cmd: ["true"] })),
  };
  return Effect.forEach(
    Object.entries(calls),
    ([call, effect]) =>
      refused(`${what}: ${call}`, effect, { _tag: "EngineNotFound", kind: "container" }),
    { concurrency: 1, discard: true },
  );
};

const actionsOf = (events: ReadonlyArray<EngineEvent>) =>
  events.map(({ action, attributes }) => {
    if (action === "kill") return `kill:${attributes["signal"] ?? ""}`;
    return action === "die" ? `die:${attributes["exitCode"] ?? ""}` : action;
  });

const nanosOf = (iso: string | null) => {
  const [seconds = "", fraction = ""] = (iso ?? "").replace("Z", "").split(".");
  return BigInt(Date.parse(`${seconds}Z`)) * 1_000_000n + BigInt(fraction.padEnd(9, "0"));
};

const textOf = (chunks: ReadonlyArray<OutputChunk>) =>
  Buffer.concat(chunks.map(({ chunk }) => chunk)).toString();
const textOn = (chunks: ReadonlyArray<OutputChunk>, stream: OutputChunk["stream"]) =>
  textOf(chunks.filter((chunk) => chunk.stream === stream));

const actionsIn = <E>(events: Fiber.Fiber<ReadonlyArray<EngineEvent>, E>) =>
  Effect.map(Fiber.join(events), actionsOf);

/** What `output` carried until its text ended with `expected`. */
const readUntil = (output: Stream.Stream<OutputChunk, EngineFailure>, expected: string) => {
  const seen: Array<OutputChunk> = [];
  return output.pipe(
    Stream.takeUntil((chunk) => {
      seen.push(chunk);
      return textOf(seen).endsWith(expected);
    }),
    Stream.runCollect,
    Effect.map(textOf),
    Effect.timeout(PATIENCE),
  );
};

/**
 * ash exits when it cannot fork. Collect each successful fork's pid in the parent shell so
 * it can count and kill the children with builtins even at the limit.
 */
const PAST_PIDS = `set -- $(
  for i in $(seq 64); do
    sleep infinity >/dev/null &
    echo "$!"
  done 2>/dev/null
)
echo "$#"
kill "$@"`;

const yields = <A, E, R>(effect: Effect.Effect<A, E, R>, expected: A, what?: string) =>
  Effect.map(effect, (found) => assert.deepStrictEqual(found, expected, what));

type Body = (kit: Kit) => Effect.Effect<void, CaseError, Scope.Scope>;

/** The fake models these too, so it cannot drift from the engine. */
const EVERYWHERE: Readonly<Record<string, Body>> = {
  "refuses an image it lacks without asking a registry, and a name already taken":
    Effect.fnUntraced(function* ({ engine, fixtures, labels, specOf, create }) {
      const registry = yield* fixtures.registry;
      const image = `${registry.host}/conformance-absent:never`;
      yield* refused("create", create("c", { image }), { _tag: "EngineNotFound", kind: "image" });
      yield* refused("inspect", engine.inspectImage(image), { _tag: "EngineNotFound" });
      const [asked, listed] = [yield* registry.requests, yield* engine.listContainers(labels)];
      assert.deepStrictEqual([asked, listed], [0, []]);

      const first = yield* create("c");
      yield* refused("same name", create("c"), { _tag: "EngineConflict" });
      const [only] = yield* engine.listContainers(labels);
      assert.include(only, { id: first, name: specOf("c").name, state: "created" });
      yield* engine.removeContainer(first);
      const second = yield* create("c");
      assert.notStrictEqual(second, first);
    }),

  "starts, stops, starts again and removes one container, telling each in order": Effect.fnUntraced(
    function* (kit) {
      const { engine, labels, create, start, stateIs, exitOf, recorded } = kit;
      const events = yield* recorded("destroy");
      const id = yield* create("c");
      yield* engine.stopContainer(id);
      yield* stateIs(id, { status: "created", running: false });
      yield* yields(exitOf(id), 0);

      yield* start(id);
      const first = yield* stateIs(id, { status: "running", running: true });
      yield* engine.startContainer(id);
      yield* stateIs(id, first);
      yield* refused("remove", engine.removeContainer(id), { _tag: "EngineConflict" });

      yield* engine.stopContainer(id);
      const stopped = yield* stateIs(id, { status: "exited", running: false, exitCode: TERM_EXIT });
      yield* engine.stopContainer(id);
      yield* stateIs(id, stopped);

      yield* start(id);
      const second = yield* stateIs(id, { status: "running", exitCode: 0, finishedAt: null });
      assert.isTrue(nanosOf(second.startedAt) > nanosOf(first.startedAt), "a new run");
      yield* engine.stopContainer(id);
      yield* engine.removeContainer(id);
      yield* isUnknown(kit, id, "removed");

      const seen = yield* Fiber.join(events);
      assert.isTrue(seen.every((event) => event.id === id));
      assert.strictEqual(seen[0]?.attributes[Label.unit], labels[Label.unit]);
      const run = ["start", "kill:15", `die:${TERM_EXIT}`, "stop"];
      // `die` and `stop` come in either order.
      const inRuns = actionsOf(seen)
        .join()
        .replaceAll(`stop,die:${TERM_EXIT}`, `die:${TERM_EXIT},stop`);
      assert.strictEqual(inRuns, ["create", ...run, ...run, "destroy"].join());
      const at = (action: string) => seen.find((event) => event.action === action)?.timeNano ?? -1n;
      assert.isTrue(at("start") >= nanosOf(first.startedAt), "start at or after StartedAt");
      assert.isTrue(at("kill") <= at("die"), "kill before die");
      assert.isTrue(at("die") >= nanosOf(stopped.finishedAt), "die at or after FinishedAt");
    },
  ),

  "reports how each run ended": Effect.fnUntraced(function* (kit) {
    const { engine, processes, running, stateIs, exitOf, recorded } = kit;
    const ends: ReadonlyArray<{
      readonly name: string;
      readonly end: (id: ContainerId) => Effect.Effect<void, EngineFailure>;
      readonly exitCode: number;
      readonly events: ReadonlyArray<string>;
      readonly memoryBytes?: number;
    }> = [
      { name: "exit", end: (id) => processes.exit(id, 3), exitCode: 3, events: ["die:3"] },
      {
        name: "kill",
        end: (id) => engine.killContainer(id),
        exitCode: KILL_EXIT,
        events: ["kill:9", "die:137"],
      },
      {
        name: "ignored",
        end: (id) =>
          Effect.andThen(processes.ignoreTerm(id), engine.stopContainer(id, { timeoutSeconds: 0 })),
        exitCode: KILL_EXIT,
        events: ["kill:15", "kill:9", "die:137"],
      },
      {
        name: "memory",
        end: processes.exhaustMemory,
        exitCode: KILL_EXIT,
        events: ["oom", "die:137"],
        memoryBytes: 16 * MiB,
      },
    ];
    for (const { name, end, exitCode, events, memoryBytes = 64 * MiB } of ends) {
      const id = yield* running(name, { resources: { cpuMillis: 250, memoryBytes } });
      const seen = yield* recorded("die");
      const waiting = yield* Effect.forkChild(exitOf(id), { startImmediately: true });
      yield* end(id);
      yield* yields(Fiber.join(waiting), exitCode, name);
      yield* yields(exitOf(id), exitCode, name);
      const actions = (yield* actionsIn(seen)).filter((action) => action !== "stop");
      assert.deepStrictEqual(Arr.dedupe(actions), events, name);
      const state = yield* stateIs(id, {
        status: "exited",
        running: false,
        pid: 0,
        exitCode,
        oomKilled: name === "memory",
      });
      assert.isTrue(nanosOf(state.finishedAt) >= nanosOf(state.startedAt), "finished after start");
      yield* refused("kill again", engine.killContainer(id), { _tag: "EngineConflict" });
      yield* engine.removeContainer(id);
    }
    const id = yield* running("removed");
    const waiting = yield* Effect.forkChild(exitOf(id), { startImmediately: true });
    yield* engine.removeContainer(id, { force: true });
    yield* yields(Fiber.join(waiting), KILL_EXIT, "removed under a wait");
  }),

  "pauses only what runs, thaws it for its SIGTERM, and kills it frozen": Effect.fnUntraced(
    function* ({ engine, running, stateIs, exitOf, recorded }) {
      const conflict = { _tag: "EngineConflict" } as const;
      const stateAmongLive = (id: ContainerId) =>
        Effect.map(engine.listLiveMounters, (all) => all.find((each) => each.id === id)?.state);
      const id = yield* running("stopped");
      yield* engine.pauseContainer(id);
      yield* stateIs(id, { status: "paused", running: true, paused: true });
      yield* yields(stateAmongLive(id), "paused");
      yield* refused("pause again", engine.pauseContainer(id), conflict);
      yield* refused("remove", engine.removeContainer(id), conflict);
      yield* engine.unpauseContainer(id);
      yield* stateIs(id, { status: "running", paused: false });
      yield* refused("unpause again", engine.unpauseContainer(id), conflict);

      yield* engine.pauseContainer(id);
      const stopping = yield* recorded("die");
      yield* engine.stopContainer(id);
      yield* yields(exitOf(id), TERM_EXIT);
      yield* stateIs(id, { status: "exited", paused: false });
      const actions = yield* actionsIn(stopping);
      assert.includeMembers(actions, ["kill:15", "unpause"]);
      yield* refused("pause exited", engine.pauseContainer(id), conflict);
      yield* yields(stateAmongLive(id), undefined);

      const frozen = yield* running("killed");
      yield* engine.pauseContainer(frozen);
      const killing = yield* recorded("die");
      yield* engine.killContainer(frozen);
      // SIGKILL ends a frozen process without a thaw.
      yield* yields(actionsIn(killing), ["kill:9", "die:137"]);
    },
  ),

  "keeps a volume while a container mounts it, and never makes a lost one again": Effect.fnUntraced(
    function* (kit) {
      const { engine, labels, volume, createVolume, create } = kit;
      const made = yield* createVolume();
      yield* yields(createVolume(), made, "the same volume");
      const mount = yield* kit.mounted;
      const id = yield* create("c", { mounts: [mount] });
      yield* refused("in use", engine.removeVolume(volume.name), { _tag: "EngineConflict" });
      yield* engine.removeContainer(id);
      yield* engine.removeVolume(volume.name);

      const lost = { _tag: "EngineNotFound", kind: "volume" } as const;
      yield* refused("create", create("c", { mounts: [mount] }), lost);
      yield* refused("inspect", engine.inspectVolume(volume.name), lost);
      yield* yields(engine.listVolumes(labels), []);
    },
  ),

  "lists by label every container whatever its state, and nothing else": Effect.fnUntraced(
    function* ({ engine, labels, create, running, exitOf }) {
      const fresh = yield* create("fresh");
      const up = yield* running("up");
      const paused = yield* running("paused");
      yield* engine.pauseContainer(paused);
      const exited = yield* running("exited");
      yield* engine.killContainer(exited);
      yield* exitOf(exited);
      const listed = yield* engine.listContainers(labels);
      assert.deepStrictEqual(Object.fromEntries(listed.map(({ id, state }) => [id, state])), {
        [fresh]: "created",
        [up]: "running",
        [paused]: "paused",
        [exited]: "exited",
      });
      yield* yields(engine.listContainers({ [Label.unit]: "elsewhere" }), []);
    },
  ),

  "never sees or touches a container of another installation or kind": Effect.fnUntraced(
    function* (kit) {
      const { engine, fixtures, labels, nameOf } = kit;
      const own = { [Label.installation]: engine.installation, [Label.kind]: "server" };
      const foreign: Readonly<Record<string, Labels>> = {
        installation: { ...own, [Label.installation]: `${engine.installation}-elsewhere` },
        kind: { ...own, [Label.kind]: "volume" },
        unlabelled: { [Label.installation]: engine.installation },
      };
      for (const [what, theirs] of Object.entries(foreign)) {
        const id = yield* fixtures.foreignContainer(nameOf(what), { ...labels, ...theirs });
        yield* isUnknown(kit, id, what);
        const listed = yield* engine.listContainers();
        assert.isFalse(
          listed.some((each) => each.id === id),
          `${what}: listed`,
        );
        // Every live container shows here, so a stop, a pause or a removal would too.
        const live = yield* engine.listLiveMounters;
        assert.strictEqual(live.find((each) => each.id === id)?.state, "running", what);
      }
    },
  ),

  "keeps what a process printed on each stream, and follows it to its exit": Effect.fnUntraced(
    function* ({ engine, processes, running, exitOf }) {
      const id = yield* running("c");
      yield* processes.print(id, "stdout", "hello");
      yield* processes.print(id, "stderr", "oops");
      const read = engine
        .logs(id, { follow: true })
        .pipe(Stream.runCollect, Effect.timeout(PATIENCE));
      const following = yield* Effect.forkChild(read, { startImmediately: true });
      yield* processes.print(id, "stdout", "bye");
      yield* processes.exit(id, 0);
      yield* exitOf(id);
      for (const chunks of [
        yield* Fiber.join(following),
        yield* read,
        yield* Stream.runCollect(engine.logs(id)),
      ]) {
        assert.strictEqual(textOn(chunks, "stdout"), "hello\nbye\n");
        assert.strictEqual(textOn(chunks, "stderr"), "oops\n");
      }
    },
  ),
};

/** The fake has no kernel, mounts or processes. */
const REAL: Readonly<Record<string, Body>> = {
  "stops with the spec's signal, else the image's, and ignores the image's VOLUME":
    Effect.fnUntraced(function* ({ engine, fixtures, labels, running, exitOf }) {
      const image = yield* fixtures.imageWith({ stopSignal: "SIGUSR1", volumes: ["/data"] });
      const stopped = Effect.fnUntraced(function* (name: string, options: Partial<ServerSpec>) {
        const id = yield* running(name, options);
        const { mounts } = yield* engine.inspectContainer(id);
        assert.deepStrictEqual(mounts, []);
        yield* engine.stopContainer(id, { timeoutSeconds: 10 });
        return yield* exitOf(id);
      });
      yield* yields(stopped("image", { image }), USR1_EXIT);
      yield* yields(stopped("spec", { image, stopSignal: "SIGUSR2" }), USR2_EXIT);
      yield* yields(engine.listVolumes(labels), []);
      yield* refused("in use", engine.removeImage(image), { _tag: "EngineConflict" });
    }),

  "writes to the host as the container's user, and never through a read-only mount":
    Effect.fnUntraced(function* (kit) {
      const { engine, fixtures, observe, volume, createVolume, running, shell } = kit;
      const dir = yield* fixtures.hostDir;
      yield* createVolume(dir);
      const id = yield* running("c", {
        user: { uid: Ownership.containerUid(1000), gid: Ownership.containerGid(1001) },
        mounts: [
          yield* kit.mounted,
          { type: "folder", source: dir, target: "/ro", readOnly: true },
        ],
      });
      const wrote = yield* shell(id, "echo kept > /data/kept && echo lost > /ro/lost");
      assert.include(wrote.stderr, "Read-only file system");
      yield* engine.removeContainer(id, { force: true });
      yield* engine.removeVolume(volume.name);
      const kept = yield* observe.hostFile(`${dir}/kept`);
      assert.deepStrictEqual(kept, { uid: 1000, gid: 1001, text: "kept\n" });
      yield* yields(observe.hostFile(`${dir}/lost`), null);
    }),

  "mounts another image read-only, for root too": Effect.fnUntraced(function* ({
    otherImage,
    running,
    shell,
  }) {
    const id = yield* running("c", {
      user: ROOT,
      mounts: [{ type: "image", source: otherImage, target: "/image" }],
    });
    const own = yield* shell(id, "cat /lib/apk/db/installed");
    const mounted = yield* shell(id, "cat /image/lib/apk/db/installed");
    assert.notInclude(own.stdout, "\nP:git\n");
    assert.include(mounted.stdout, "\nP:git\n");
    const wrote = yield* shell(id, "touch /image/written");
    assert.include(wrote.stderr, "Read-only file system");
  }),

  "mounts each tmpfs and /dev/shm with the size, mode and flags its policy resolves":
    Effect.fnUntraced(function* ({ engine, specOf, running, shell }) {
      const mode = FileMode.tmpfsOf({
        owner: { r: true, w: true, x: true },
        group: { r: true, x: true },
        other: {},
      });
      const options = {
        tmpfs: [{ path: "/scratch", sizeBytes: 8 * MiB, mode }],
        // Not the runtime's own 64 MiB default, so an engine ignoring it shows.
        shmSizeBytes: 24 * MiB,
      };
      const { installation } = engine;
      const spec = yield* backendSpec(installation, specOf("c", options));
      const { tmpfs } = Policy.resolve(spec, { installation, lsm: "none" });
      const id = yield* running("c", options);
      const { stdout } = yield* shell(id, "cat /proc/mounts");
      const optionsAt = (path: string) =>
        stdout
          .split("\n")
          .find((line) => line.includes(` ${path} `))
          ?.split(" ")[3]
          ?.split(",") ?? [];
      for (const { path, bytes, exec, mode: given } of tmpfs) {
        const found = optionsAt(path);
        assert.includeMembers(found, [`size=${bytes / 1024}k`, "nosuid", "nodev"], path);
        assert.strictEqual(found.includes("noexec"), !exec, path);
        // The kernel lists a mode only when it is not its default, 1777.
        const modes = found.filter((option) => option.startsWith("mode="));
        assert.deepStrictEqual(modes, given === mode ? ["mode=750"] : [], path);
      }
      assert.include(optionsAt("/dev/shm"), `size=${24 * 1024}k`);
    }),

  "confines every kind as resolved: no mount or user namespace, its capabilities, no_new_privs, seccomp and pids":
    Effect.fnUntraced(function* ({ engine, processes, specOf, create, stateIs, shell }) {
      // As root inside, so only the policy stands between the process and the host.
      const base = { ...specOf("c", { user: ROOT }), mounts: [] };
      const NET_BIND_SERVICE = 1 << 10;
      const kinds: ReadonlyArray<RuntimeContainer> = [
        { ...base, kind: "server", capAdd: ["NET_BIND_SERVICE"] },
        { ...base, kind: "installer" },
        { ...base, kind: "helper", readOnlyRootfs: true },
        { ...base, kind: "gateway", capAdd: ["NET_BIND_SERVICE"] },
        { ...base, kind: "builder" },
        { ...base, kind: "builder", userNamespaces: true },
      ];
      for (const [index, kind] of kinds.entries()) {
        const spec = { ...kind, name: `${base.name}-${index}` };
        const what = `${spec.kind} ${index}`;
        const isNested = spec.kind === "builder" && spec.userNamespaces === true;
        const id = yield* engine.createContainer(spec);
        yield* engine.startContainer(id);
        yield* processes.ready(id);
        const status = yield* shell(
          id,
          "grep -E '^(CapEff|CapBnd|NoNewPrivs|Seccomp):' /proc/self/status",
        );
        const capabilities = (spec.capAdd ?? []).length > 0 ? NET_BIND_SERVICE : 0;
        const hex = capabilities.toString(16).padStart(16, "0");
        const privileges = isNested ? "NoNewPrivs: 0\nSeccomp: 0\n" : "NoNewPrivs: 1\nSeccomp: 2\n";
        assert.strictEqual(
          status.stdout.replace(/[ \t]+/gu, " "),
          `CapEff: ${hex}\nCapBnd: ${hex}\n${privileges}`,
          what,
        );
        const root = yield* shell(id, "touch /written");
        const isRefused = root.stderr.includes("Read-only file system");
        assert.strictEqual(isRefused, spec.readOnlyRootfs === true, what);
        const mount = yield* shell(id, "mkdir -p /tmp/m && mount -t tmpfs t /tmp/m");
        assert.notStrictEqual(mount.exitCode, 0, `${what}: mount`);
        if (isNested) continue;
        const unshare = yield* shell(
          id,
          "command -v unshare >/dev/null || exit 127; unshare -U true",
        );
        assert.notInclude([0, 127], unshare.exitCode, `${what}: a nested user namespace`);
      }
      // `PROGRAM` forks on every loop and can itself die at the limit, taking the command with it.
      const id = yield* create("pids", {
        entrypoint: ["sleep", "infinity"],
        resources: { cpuMillis: 250, memoryBytes: 64 * MiB, pidsLimit: 32 },
      });
      yield* engine.startContainer(id);
      const forked = yield* shell(id, PAST_PIDS);
      assert.match(forked.stdout, /^\d+\n$/u, forked.stderr);
      assert.isAbove(Number(forked.stdout), 0, "some forks ran");
      assert.isBelow(Number(forked.stdout), 32, "the rest were refused");
      yield* stateIs(id, { running: true });
    }),

  "masks a container's secrets in its log, its attached output, its commands and errors":
    Effect.fnUntraced(function* ({ engine, observe, create, shell }) {
      const token = { secret: Redacted.make(SECRET), version: "1" };
      const id = yield* create("c", {
        env: { TOKEN: token },
        alsoSecret: [Redacted.make("from-a-file")],
        entrypoint: ["sh", "-c", 'echo "$TOKEN from-a-file"; exec sleep 60'],
      });
      const session = yield* engine.attach(id);
      const attached = yield* Effect.forkChild(readUntil(session.output, "\n"), {
        startImmediately: true,
      });
      yield* engine.startContainer(id);
      const masked = "[alloco_secret] [alloco_secret]\n";
      yield* yields(Fiber.join(attached), masked);
      yield* yields(readUntil(engine.logs(id, { follow: true }), "\n"), masked);
      const stored = yield* observe.storedLog(id);
      assert.include(stored ?? "", masked.trimEnd());
      assert.notInclude(stored ?? "", SECRET);
      const ran = yield* shell(id, 'echo "out $TOKEN"; echo "err $TOKEN" >&2');
      assert.include(ran, { stdout: "out [alloco_secret]\n", stderr: "err [alloco_secret]\n" });
      const maskText = yield* engine.maskText(id);
      assert.strictEqual(maskText(`a ${SECRET}`), "a [alloco_secret]");

      const start = SECRET.slice(0, 3);
      const asking = yield* create("asking", {
        env: { TOKEN: token },
        entrypoint: ["sh", "-c", `printf 'say ${start}'; exec sleep 60`],
      });
      yield* engine.startContainer(asking);
      const prompt = yield* readUntil(engine.logs(asking, { follow: true }), start);
      assert.strictEqual(prompt, `say ${start}`);

      const failed = yield* Effect.flip(create("nameless", { env: { "": token } })).pipe(
        Effect.orDie,
      );
      assert.strictEqual(failed._tag, "EngineBadRequest");
      assert.notInclude(`${failed.message} ${String(failed)}`, SECRET);
    }),

  "keeps a streamed container's output out of every log": Effect.fnUntraced(function* ({
    engine,
    processes,
    observe,
    running,
  }) {
    const id = yield* running("streamed", { streamsOutput: true });
    yield* processes.print(id, "stdout", "printed");
    yield* yields(observe.storedLog(id), null);
    const read = yield* Stream.runCollect(engine.logs(id)).pipe(Effect.timeout(PATIENCE));
    assert.deepStrictEqual(read, []);
  }),
};

/** The cases `target` must pass. */
export const casesOn = (target: "fake" | "containerd") =>
  Object.entries(target === "fake" ? EVERYWHERE : { ...EVERYWHERE, ...REAL }).map(
    ([name, body], index) => ({
      name,
      run: (subject: Subject) =>
        Effect.scoped(Engine.use((engine) => body(kitOf(subject, engine, `case${index}`)))),
    }),
  );
