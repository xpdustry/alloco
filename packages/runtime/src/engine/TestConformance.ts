import { FileMode, Ownership, Ids } from "@alloco/contract";
import { assert } from "@effect/vitest";
import * as Arr from "effect/Array";
import type * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { identity } from "effect/Function";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Str from "effect/String";

import * as Policy from "./ContainerPolicy.ts";
import { Engine } from "./Engine.ts";
import type { EngineFailure } from "./EngineErrors.ts";
import type {
  ContainerCreateSpec,
  RuntimeContainer,
  ContainerId,
  ContainerInspect,
  EngineEvent,
  OutputChunk,
} from "./EngineTypes.ts";
import { Label, type Labels } from "./Labels.ts";
import { preparedMount, backendSpec } from "./VolumePresence.ts";

export interface Processes {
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
}

/** What a case reads around the engine, from where the backend keeps it. */
export interface Observers {
  /** The output the backend persisted for `id`, wherever it keeps it; `null` when it kept none. */
  readonly storedLog: (id: ContainerId) => Effect.Effect<string | null>;
  /** A host file as this process sees it; `null` when there is none. */
  readonly hostFile: (path: string) => Effect.Effect<HostFile | null>;
}

export interface HostFile {
  readonly uid: number;
  readonly gid: number;
  readonly text: string;
}

/** What a case sets up beside the engine under test. */
export interface Fixtures {
  /** A registry that counts what it is asked, at `host` (`host:port`), for the scope. */
  readonly registry: Effect.Effect<
    { readonly host: string; readonly requests: Effect.Effect<number> },
    never,
    Scope.Scope
  >;
  /** An image of `Subject.image`'s files that declares `config`, by a reference the engine holds. */
  readonly imageWith: (config: {
    readonly volumes?: ReadonlyArray<string>;
    readonly stopSignal?: string;
  }) => Effect.Effect<string>;
  /** A running container the engine under test did not make, carrying `labels`. */
  readonly foreignContainer: (name: string, labels: Labels) => Effect.Effect<ContainerId>;
  /** A directory anyone may write, seen at one path by this process and by containers. */
  readonly hostDir: Effect.Effect<string, never, Scope.Scope>;
}

/** Where a case runs: the fake, or a real backend. */
export type Target = "fake" | "containerd";

export type Need = "evidence" | "restartingState";

export interface Subject {
  readonly target: Target;
  readonly capabilities: ReadonlySet<Need>;
  readonly image: string;
  /** An image the engine holds besides `image`: Alpine's files with `git` installed. */
  readonly otherImage: string;
  readonly prefix: string;
  readonly processes: Processes;
  readonly observe: Observers;
  readonly fixtures: Fixtures;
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
const ABSENT_IMAGE = "conformance-absent:never";
const TERM_EXIT = 143;
const KILL_EXIT = 137;
const PATIENCE = "30 seconds";

interface Made {
  readonly subject: Subject;
  readonly scope: string;
}

const tagOf = ({ subject, scope }: Made): Labels => ({
  [Label.unit]: `${subject.prefix}-${scope}`,
});

const volumeId = Ids.VolumeId.make("vol_01jz0000000000000000000000");
const mounted = (engine: Engine["Service"], engineVolume: string) =>
  preparedMount(engine, {
    volumeId,
    target: "/data",
    readOnly: false,
    preparation: { engineVolume, handOver: true, permissions: "skipped" },
  }).pipe(Effect.orDie);
type ServerSpec = Extract<RuntimeContainer, { readonly kind: "server" }>;
type SpecOptions = Partial<
  Pick<
    ServerSpec,
    | "image"
    | "user"
    | "entrypoint"
    | "env"
    | "stopSignal"
    | "tmpfs"
    | "shmSizeBytes"
    | "mounts"
    | "console"
    | "streamsOutput"
  >
> & { readonly memoryBytes?: number; readonly pidsLimit?: number };

const specOf = (
  made: Made,
  name: string,
  { memoryBytes, pidsLimit, ...options }: SpecOptions = {},
): ServerSpec => ({
  name: `${made.subject.prefix}-${made.scope}-${name}`,
  kind: "server",
  labels: tagOf(made),
  image: made.subject.image,
  user: { uid: Ownership.containerUid(1000), gid: Ownership.containerGid(1000) },
  entrypoint: ["sh", "-c", PROGRAM],
  resources: {
    cpuMillis: 250,
    memoryBytes: memoryBytes ?? 64 * MiB,
    ...(pidsLimit === undefined ? {} : { pidsLimit }),
  },
  network: { mode: "none" },
  ...options,
});

const create = Effect.fnUntraced(function* (
  made: Made,
  name: string,
  options?: Parameters<typeof specOf>[2],
) {
  const engine = yield* Engine;
  return yield* engine.createContainer(specOf(made, name, options));
});

const running = Effect.fnUntraced(function* (made: Made, name: string, options?: SpecOptions) {
  const engine = yield* Engine;
  const id = yield* create(made, name, options);
  yield* engine.startContainer(id);
  yield* made.subject.processes.ready(id);
  return id;
});

const waited = Effect.fnUntraced(function* (id: ContainerId) {
  const engine = yield* Engine;
  return yield* engine.waitContainer(id).pipe(Effect.timeout(PATIENCE));
});

const stateIs = Effect.fnUntraced(function* (
  id: ContainerId,
  expected: Partial<ContainerInspect["state"]>,
  what?: string,
) {
  const engine = yield* Engine;
  const found = yield* engine.inspectContainer(id);
  assert.include(found.state, expected, what);
  return found.state;
});

const refused = <A, R>(
  what: string,
  call: Effect.Effect<A, EngineFailure, R>,
  expected: Partial<Record<string, unknown>> & { readonly _tag: EngineFailure["_tag"] },
) =>
  Effect.match(call, {
    onFailure: (error) => assert.include(error, expected, `${what}: ${error.message}`),
    onSuccess: () => assert.fail(`${what}: the engine accepted it`),
  });

/** The next `count` events of `made`'s containers, or those up to the first `die`. */
const recordEvents = Effect.fnUntraced(function* (
  made: Made,
  count: number | "die",
  after?: EngineEvent["action"],
) {
  const engine = yield* Engine;
  const stream = yield* engine.events({
    type: ["container"],
    event: [
      "create",
      "start",
      "kill",
      "oom",
      "die",
      "stop",
      "restart",
      "destroy",
      "pause",
      "unpause",
    ],
    labels: tagOf(made),
  });
  return yield* stream.pipe(
    after === undefined ? identity : Stream.dropUntil((event) => event.action === after),
    count === "die" ? Stream.takeUntil((event) => event.action === "die") : Stream.take(count),
    Stream.runCollect,
    Effect.timeout(PATIENCE),
    Effect.forkScoped({ startImmediately: true }),
  );
});

const actionsOf = (events: ReadonlyArray<EngineEvent>) =>
  Arr.map(events, (event) =>
    event.action === "kill" ? `kill:${event.attributes["signal"] ?? ""}` : event.action,
  );

// `Date.parse` truncates to milliseconds, and RFC 3339 allows fewer than nine fractional digits.
const nanosOf = (iso: string | null) => {
  const [whole = "", fraction = ""] = (iso ?? "").replace(/Z$/u, "").split(".");
  const millis = Date.parse(`${whole}Z`);
  assert.isFalse(Number.isNaN(millis), `a time: ${String(iso)}`);
  return BigInt(millis) * 1_000_000n + BigInt(fraction.padEnd(9, "0").slice(0, 9));
};

const textOn = (chunks: ReadonlyArray<OutputChunk>, stream: OutputChunk["stream"]) => {
  const decoder = new TextDecoder();
  return Arr.join(
    Arr.map(
      Arr.filter(chunks, (chunk) => chunk.stream === stream),
      (chunk) => decoder.decode(chunk.chunk),
    ),
    "",
  );
};

/** `script` run by `sh` in `id` to its end: what it printed on each stream, and its exit code. */
const shell = (id: ContainerId, script: string) =>
  Effect.scoped(
    Effect.gen(function* () {
      const engine = yield* Engine;
      const session = yield* engine.exec(id, { cmd: ["sh", "-c", script] });
      const chunks = yield* Stream.runCollect(session.output).pipe(Effect.timeout(PATIENCE));
      // The output can end a moment before the engine records the exit.
      const state = yield* session.inspect.pipe(
        Effect.repeat({
          until: (each) => each.exitCode !== null,
          schedule: Schedule.spaced("50 millis"),
        }),
        Effect.timeout(PATIENCE),
      );
      return {
        stdout: textOn(chunks, "stdout"),
        stderr: textOn(chunks, "stderr"),
        exitCode: state.exitCode,
      };
    }),
  );

/** What `output` carried until its text held `expected`. */
const readUntil = (output: Stream.Stream<OutputChunk, EngineFailure>, expected: string) =>
  output.pipe(
    Stream.mapAccum(
      () => "",
      (seen, chunk) => {
        const text = seen + new TextDecoder().decode(chunk.chunk);
        return [text, [text]];
      },
    ),
    Stream.takeUntil((text) => text.includes(expected)),
    Stream.runLast,
    Effect.timeout(PATIENCE),
  );

/** The kernel's mount options for `path` inside `id`, as `/proc/mounts` lists them. */
const mountOptions = Effect.fnUntraced(function* (id: ContainerId, path: string) {
  const mounts = yield* shell(id, "cat /proc/mounts");
  const line = Arr.findFirst(Str.split(mounts.stdout, "\n"), (each) =>
    Str.includes(` ${path} `)(each),
  );
  assert.isTrue(Option.isSome(line), `${path} is mounted:\n${mounts.stdout}`);
  return Str.split(Option.getOrElse(line, () => "").split(" ")[3] ?? "", ",");
});

/**
 * Starts 64 sleeps in a subshell, since ash gives up on a fork it cannot make, then counts and
 * kills them with builtins alone: past the pids limit, a `pgrep` or `pkill` could not fork either.
 */
const PAST_PIDS = `(for i in $(seq 64); do sleep 30 & done) 2>/dev/null
sleep 1
n=0; pids=
for f in /proc/[0-9]*/comm; do
  read -r c < "$f" 2>/dev/null && [ "$c" = sleep ] && n=$((n + 1)) && pids="$pids \${f#/proc/}"
done
echo "$n"
for p in $pids; do kill "\${p%/comm}" 2>/dev/null; done; true`;

/** `0750`: a tmpfs mode no default has. */
const OWNER_AND_GROUP = {
  owner: { r: true, w: true, x: true },
  group: { r: true, x: true },
  other: {},
};

const EVERY = { r: true, w: true, x: true } as const;
const TMPFS_DEFAULT_MODE = FileMode.tmpfsOf({
  owner: EVERY,
  group: EVERY,
  other: EVERY,
  sticky: true,
});

/** Linux capability numbers, for the ones the cases grant. */
const CAPABILITIES: Readonly<Record<string, bigint>> = { NET_BIND_SERVICE: 10n };

/** The capability mask `names` make, as `/proc/<pid>/status` spells it. */
const capabilityMask = (names: ReadonlyArray<string>) =>
  Arr.reduce(names, 0n, (bits, name) => {
    const bit = CAPABILITIES[name];
    assert.isDefined(bit, `the number of ${name}`);
    return bits | (1n << (bit ?? 0n));
  })
    .toString(16)
    .padStart(16, "0");

/** The secret a case hands the engine; it must never come back in an error. */
const SECRET = "conformance-secret-6c1f";

type CaseError = EngineFailure | Cause.TimeoutError;

export interface Case {
  readonly name: string;
  readonly suite: "api" | "runtime";
  readonly needs: ReadonlyArray<Need>;
  /** Where it must pass. */
  readonly mustPass: ReadonlyArray<Target>;
  readonly run: (subject: Subject) => Effect.Effect<void, CaseError, Engine>;
}

/** Both: the fake models it, so running it there keeps the fake from drifting off the engine. */
const EVERYWHERE: ReadonlyArray<Target> = ["fake", "containerd"];
/** Only where a real runtime runs it: the fake has no kernel, mounts or processes. */
const REAL: ReadonlyArray<Target> = ["containerd"];

/** Whether `subject` must pass `each`; one it must pass, it runs, whatever it lacks. */
export const requiredOn = (each: Case, subject: Pick<Subject, "target">) =>
  each.mustPass.includes(subject.target);

/** `each` on `subject`, failing first should the backend lack a need: a missing need is no pass. */
export const qualify = (each: Case, subject: Subject) => {
  if (!requiredOn(each, subject)) {
    return Effect.die(`"${each.name}" is not one ${subject.target} must pass`);
  }
  const missing = Arr.filter(each.needs, (need) => !subject.capabilities.has(need));
  return missing.length > 0
    ? Effect.die(`${subject.target} must pass "${each.name}" but lacks ${Arr.join(missing, ", ")}`)
    : each.run(subject);
};

const scoped =
  (scope: string, body: (made: Made) => Effect.Effect<void, CaseError, Engine | Scope.Scope>) =>
  (subject: Subject) =>
    Effect.scoped(body({ subject, scope }));

const apiCases: ReadonlyArray<Case> = [
  {
    name: "refuses a create whose image the engine lacks, and pulls nothing",
    suite: "api",
    needs: [],
    mustPass: EVERYWHERE,
    run: scoped("absent", (made) =>
      Effect.gen(function* () {
        const engine = yield* Engine;
        const registry = yield* made.subject.fixtures.registry;
        const absent = `${registry.host}/${ABSENT_IMAGE}`;
        const spec = { ...specOf(made, "c"), image: absent };
        yield* refused("create", engine.createContainer(spec), {
          _tag: "EngineNotFound",
          kind: "image",
        });
        const listed = yield* engine.listContainers(tagOf(made));
        assert.deepStrictEqual(listed, []);
        yield* refused("inspect", engine.inspectImage(absent), { _tag: "EngineNotFound" });
        const asked = yield* registry.requests;
        assert.strictEqual(asked, 0, "the registry was never asked");
      }),
    ),
  },
  {
    name: "refuses a name already taken, and frees it with the container's removal",
    suite: "api",
    needs: [],
    mustPass: EVERYWHERE,
    run: scoped("taken", (made) =>
      Effect.gen(function* () {
        const engine = yield* Engine;
        const first = yield* create(made, "c");
        yield* refused("second create", engine.createContainer(specOf(made, "c")), {
          _tag: "EngineConflict",
        });
        const listed = yield* engine.listContainers(tagOf(made));
        assert.deepStrictEqual(
          Arr.map(listed, (each) => [each.id, each.name]),
          [[first, specOf(made, "c").name]],
        );

        yield* engine.removeContainer(first);
        const second = yield* create(made, "c");
        assert.notStrictEqual(second, first);
      }),
    ),
  },
  {
    name: "starts a started container and stops a stopped one as no-ops",
    suite: "api",
    needs: [],
    mustPass: EVERYWHERE,
    run: scoped("idempotent", (made) =>
      Effect.gen(function* () {
        const engine = yield* Engine;
        const id = yield* create(made, "c");
        yield* engine.stopContainer(id);
        yield* stateIs(id, { status: "created", running: false });

        yield* engine.startContainer(id);
        yield* made.subject.processes.ready(id);
        const started = yield* stateIs(id, { status: "running" });
        yield* engine.startContainer(id);
        yield* stateIs(id, { status: "running", running: true, startedAt: started.startedAt });

        yield* engine.stopContainer(id);
        const stopped = yield* stateIs(id, {
          status: "exited",
          running: false,
          exitCode: TERM_EXIT,
        });
        yield* engine.stopContainer(id);
        yield* stateIs(id, stopped, "a second stop changes nothing");
      }),
    ),
  },
  {
    name: "refuses to remove a running or paused container without force",
    suite: "api",
    needs: [],
    mustPass: EVERYWHERE,
    run: scoped("remove", (made) =>
      Effect.gen(function* () {
        const engine = yield* Engine;
        const id = yield* running(made, "c");
        yield* refused("running", engine.removeContainer(id), { _tag: "EngineConflict" });
        yield* stateIs(id, { running: true });

        yield* engine.pauseContainer(id);
        yield* refused("paused", engine.removeContainer(id), { _tag: "EngineConflict" });
        yield* stateIs(id, { status: "paused", paused: true });

        yield* engine.removeContainer(id, { force: true });
        yield* refused("after removal", engine.inspectContainer(id), { _tag: "EngineNotFound" });
      }),
    ),
  },
  {
    name: "answers every call on a removed container as not found",
    suite: "api",
    needs: [],
    mustPass: EVERYWHERE,
    run: scoped("gone", (made) =>
      Effect.gen(function* () {
        const engine = yield* Engine;
        const id = yield* running(made, "c");
        yield* engine.removeContainer(id, { force: true });
        const calls: ReadonlyArray<readonly [string, Effect.Effect<unknown, EngineFailure>]> = [
          ["inspect", engine.inspectContainer(id)],
          ["start", engine.startContainer(id)],
          ["stop", engine.stopContainer(id)],
          ["kill", engine.killContainer(id)],
          ["pause", engine.pauseContainer(id)],
          ["unpause", engine.unpauseContainer(id)],
          ["remove", engine.removeContainer(id)],
          ["remove --force", engine.removeContainer(id, { force: true })],
          ["update", engine.updateContainer(id, { cpuMillis: 250, memoryBytes: 64 * MiB })],
          ["wait", engine.waitContainer(id)],
          ["stats", engine.stats(id)],
          ["logs", Stream.runDrain(engine.logs(id))],
        ];
        yield* Effect.forEach(
          calls,
          ([what, call]) => refused(what, call, { _tag: "EngineNotFound", kind: "container" }),
          { concurrency: 1, discard: true },
        );
      }),
    ),
  },
  {
    name: "waits on a container not running at once, and on a running one until it exits",
    suite: "api",
    needs: [],
    mustPass: EVERYWHERE,
    run: scoped("wait", (made) =>
      Effect.gen(function* () {
        const engine = yield* Engine;
        const fresh = yield* create(made, "fresh");
        const freshExit = yield* waited(fresh);
        assert.deepStrictEqual(freshExit, { exitCode: 0 });

        const id = yield* running(made, "c");
        const waiting = yield* Effect.forkChild(waited(id), { startImmediately: true });
        yield* made.subject.processes.exit(id, 3);
        const exit = yield* Fiber.join(waiting);
        assert.deepStrictEqual(exit, { exitCode: 3 });
        const again = yield* waited(id);
        assert.deepStrictEqual(again, { exitCode: 3 });
        yield* engine.removeContainer(id);
      }),
    ),
  },
  {
    name: "ends a wait with the kill's exit when the container is force-removed under it",
    suite: "api",
    needs: [],
    mustPass: EVERYWHERE,
    run: scoped("wait-removed", (made) =>
      Effect.gen(function* () {
        const engine = yield* Engine;
        const id = yield* running(made, "c");
        const waiting = yield* Effect.forkChild(waited(id), { startImmediately: true });
        yield* engine.removeContainer(id, { force: true });
        const exit = yield* Fiber.join(waiting);
        assert.deepStrictEqual(exit, { exitCode: KILL_EXIT });
      }),
    ),
  },
  {
    name: "says when the host booted, which is before any run",
    suite: "api",
    needs: ["evidence"],
    mustPass: EVERYWHERE,
    run: scoped("boot", (made) =>
      Effect.gen(function* () {
        const engine = yield* Engine;
        const before = yield* engine.info;
        const id = yield* running(made, "c");
        const state = yield* stateIs(id, { running: true });
        assert.isTrue(
          nanosOf(before.bootedAt) < nanosOf(state.startedAt),
          "a run starts after the boot",
        );
        const after = yield* engine.info;
        assert.strictEqual(after.bootedAt, before.bootedAt);
      }),
    ),
  },
  {
    name: "reports a stop as create, start, kill, die and stop, then destroy, in that order",
    suite: "api",
    needs: ["evidence"],
    mustPass: EVERYWHERE,
    run: scoped("events", (made) =>
      Effect.gen(function* () {
        const engine = yield* Engine;
        const events = yield* recordEvents(made, 6);
        const id = yield* create(made, "c");
        yield* engine.startContainer(id);
        yield* made.subject.processes.ready(id);
        yield* engine.stopContainer(id);
        yield* engine.removeContainer(id);
        const seen = yield* Fiber.join(events);
        assert.isTrue(Arr.every(seen, (event) => event.id === id));
        const actions = actionsOf(seen);
        assert.deepStrictEqual(actions.slice(0, 3), ["create", "start", "kill:15"]);
        assert.sameMembers(actions.slice(3, 5), ["die", "stop"]);
        assert.deepStrictEqual(actions.slice(5), ["destroy"]);
        const die = seen.find((event) => event.action === "die");
        assert.strictEqual(die?.attributes["exitCode"], "143");
        assert.strictEqual(seen[0]?.attributes[Label.unit], tagOf(made)[Label.unit]);
      }),
    ),
  },
  {
    name: "times a run's events from its start: its kill before its die, its die after its end",
    suite: "api",
    needs: ["evidence"],
    mustPass: EVERYWHERE,
    run: scoped("times", (made) =>
      Effect.gen(function* () {
        const engine = yield* Engine;
        const events = yield* recordEvents(made, 5);
        const id = yield* running(made, "c");
        yield* engine.stopContainer(id);
        const state = yield* stateIs(id, { running: false });
        const seen = yield* Fiber.join(events);
        const at = (action: string) =>
          seen.find((event) => event.action === action)?.timeNano ?? -1n;
        const [startedAt, finishedAt] = [nanosOf(state.startedAt), nanosOf(state.finishedAt)];
        assert.isTrue(at("start") >= startedAt, "start at or after StartedAt");
        assert.isTrue(at("kill") >= startedAt && at("kill") <= at("die"), "kill within the run");
        assert.isTrue(at("die") >= finishedAt, "die at or after FinishedAt");
      }),
    ),
  },
  {
    name: "refuses to mount a volume that was removed, and never recreates it",
    suite: "api",
    needs: [],
    mustPass: EVERYWHERE,
    run: scoped("lost-volume", (made) =>
      Effect.gen(function* () {
        const engine = yield* Engine;
        const name = `${made.subject.prefix}-${made.scope}`;
        yield* engine.createVolume({
          name,
          kind: "volume",
          labels: { ...tagOf(made), [Label.volume]: volumeId },
        });
        const mount = yield* mounted(engine, name);
        yield* engine.removeVolume(name);
        yield* refused("create", create(made, "c", { mounts: [mount] }), {
          _tag: "EngineNotFound",
          kind: "volume",
        });
        yield* refused("inspect", engine.inspectVolume(name), { _tag: "EngineNotFound" });
      }),
    ),
  },
  {
    name: "refuses to remove a volume any container mounts, even one never started",
    suite: "api",
    needs: [],
    mustPass: EVERYWHERE,
    run: scoped("volume-in-use", (made) =>
      Effect.gen(function* () {
        const engine = yield* Engine;
        const name = `${made.subject.prefix}-${made.scope}`;
        const spec = {
          name,
          kind: "volume",
          labels: { ...tagOf(made), [Label.volume]: volumeId },
        } as const;
        const volume = yield* engine.createVolume(spec);
        assert.strictEqual(volume.name, name);
        const again = yield* engine.createVolume(spec);
        assert.deepStrictEqual(again, volume, "creating it again answers the same volume");
        const id = yield* create(made, "c", {
          mounts: [yield* mounted(engine, name)],
        });
        yield* refused("in use", engine.removeVolume(name), { _tag: "EngineConflict" });

        yield* engine.removeContainer(id);
        yield* engine.removeVolume(name);
        yield* refused("removed", engine.inspectVolume(name), { _tag: "EngineNotFound" });
      }),
    ),
  },
  {
    name: "lists by label every container whatever its state, and nothing else",
    suite: "api",
    needs: [],
    mustPass: EVERYWHERE,
    run: scoped("list", (made) =>
      Effect.gen(function* () {
        const engine = yield* Engine;
        const fresh = yield* create(made, "fresh");
        const up = yield* running(made, "up");
        const paused = yield* running(made, "paused");
        yield* engine.pauseContainer(paused);
        const exited = yield* running(made, "exited");
        yield* engine.killContainer(exited);
        yield* waited(exited);

        const listed = yield* engine.listContainers(tagOf(made));
        assert.sameDeepMembers(
          Arr.map(listed, (each) => [each.id, each.state]),
          [
            [fresh, "created"],
            [up, "running"],
            [paused, "paused"],
            [exited, "exited"],
          ],
        );
        const elsewhere = yield* engine.listContainers({
          [Label.unit]: `${made.subject.prefix}-elsewhere`,
        });
        assert.deepStrictEqual(elsewhere, []);
      }),
    ),
  },
  {
    name: "answers a container of another installation or kind as not found, lists it nowhere and leaves it be",
    suite: "api",
    needs: [],
    mustPass: EVERYWHERE,
    run: scoped("foreign", (made) =>
      Effect.gen(function* () {
        const engine = yield* Engine;
        const tag = tagOf(made);
        const planted = [
          [
            "installation",
            {
              ...tag,
              [Label.installation]: `${engine.installation}-elsewhere`,
              [Label.kind]: "server",
            },
          ],
          ["kind", { ...tag, [Label.installation]: engine.installation, [Label.kind]: "volume" }],
        ] as const;
        for (const [what, labels] of planted) {
          const name = `${made.subject.prefix}-${made.scope}-${what}`;
          const id = yield* made.subject.fixtures.foreignContainer(name, labels);
          const calls: ReadonlyArray<readonly [string, Effect.Effect<unknown, EngineFailure>]> = [
            ["inspect", engine.inspectContainer(id)],
            ["start", engine.startContainer(id)],
            ["stop", engine.stopContainer(id)],
            ["kill", engine.killContainer(id)],
            ["pause", engine.pauseContainer(id)],
            ["unpause", engine.unpauseContainer(id)],
            ["update", engine.updateContainer(id, { cpuMillis: 250, memoryBytes: 64 * MiB })],
            ["remove", engine.removeContainer(id)],
            ["remove --force", engine.removeContainer(id, { force: true })],
            ["wait", engine.waitContainer(id)],
            ["stats", engine.stats(id)],
            ["logs", Stream.runDrain(engine.logs(id))],
            // A session opened would run in, or read from, a container that is not ours.
            ["attach", Effect.scoped(engine.attach(id))],
            ["exec", Effect.scoped(engine.exec(id, { cmd: ["true"] }))],
          ];
          yield* Effect.forEach(
            calls,
            ([call, effect]) =>
              refused(`${what}: ${call}`, effect, { _tag: "EngineNotFound", kind: "container" }),
            { concurrency: 1, discard: true },
          );
          const listed = yield* engine.listContainers();
          assert.notInclude(
            Arr.map(listed, (each) => each.id),
            id,
            `${what}: listed`,
          );
          // Every unowned live container shows here, so a stop, a pause or a removal would too.
          const live = yield* engine.listLiveMounters;
          assert.deepInclude(
            Arr.map(live, (each) => [each.id, each.state]),
            [id, "running"],
            `${what}: left running`,
          );
        }
      }),
    ),
  },
  {
    name: "ignores the VOLUME an image declares",
    suite: "api",
    needs: [],
    mustPass: EVERYWHERE,
    run: scoped("declared", (made) =>
      Effect.gen(function* () {
        const engine = yield* Engine;
        const image = yield* made.subject.fixtures.imageWith({ volumes: ["/data"] });
        const id = yield* running(made, "c", { image });
        const { mounts } = yield* engine.inspectContainer(id);
        assert.deepStrictEqual(mounts, []);
        const volumes = yield* engine.listVolumes(tagOf(made));
        assert.deepStrictEqual(volumes, []);
      }),
    ),
  },
];

/** Signals, kernel and I/O: every one the fake models today stays on it too. */
const runtimeCases: ReadonlyArray<Case> = [
  {
    name: "reports a process's own exit: its code, its finish time and its die event",
    suite: "runtime",
    needs: ["evidence"],
    mustPass: EVERYWHERE,
    run: scoped("exit", (made) =>
      Effect.gen(function* () {
        const id = yield* running(made, "c");
        const events = yield* recordEvents(made, 1);
        yield* made.subject.processes.exit(id, 3);
        const exit = yield* waited(id);
        assert.deepStrictEqual(exit, { exitCode: 3 });
        const state = yield* stateIs(id, {
          status: "exited",
          running: false,
          paused: false,
          oomKilled: false,
          exitCode: 3,
          pid: 0,
        });
        assert.isTrue(
          nanosOf(state.finishedAt) >= nanosOf(state.startedAt),
          "finished after start",
        );
        const [die] = yield* Fiber.join(events);
        assert.strictEqual(die?.action, "die");
        assert.strictEqual(die?.attributes["exitCode"], "3");
      }),
    ),
  },
  {
    name: "kills with SIGKILL by default, reported as signal 9 and exit 137, once",
    suite: "runtime",
    needs: ["evidence"],
    mustPass: EVERYWHERE,
    run: scoped("kill", (made) =>
      Effect.gen(function* () {
        const engine = yield* Engine;
        const id = yield* running(made, "c");
        const events = yield* recordEvents(made, 2);
        yield* engine.killContainer(id);
        const exit = yield* waited(id);
        assert.deepStrictEqual(exit, { exitCode: KILL_EXIT });
        yield* stateIs(id, { running: false, exitCode: KILL_EXIT, oomKilled: false });
        const seen = yield* Fiber.join(events);
        assert.deepStrictEqual(actionsOf(seen), ["kill:9", "die"]);
        yield* refused("kill again", engine.killContainer(id), { _tag: "EngineConflict" });
      }),
    ),
  },
  {
    name: "stops a process that ignores SIGTERM with SIGKILL once its grace is over",
    suite: "runtime",
    needs: ["evidence"],
    mustPass: EVERYWHERE,
    run: scoped("grace", (made) =>
      Effect.gen(function* () {
        const engine = yield* Engine;
        const id = yield* running(made, "c");
        yield* made.subject.processes.ignoreTerm(id);
        const events = yield* recordEvents(made, 4);
        yield* engine.stopContainer(id, { timeoutSeconds: 0 });
        yield* stateIs(id, { running: false, exitCode: KILL_EXIT });
        const seen = yield* Fiber.join(events);
        const actions = actionsOf(seen);
        assert.deepStrictEqual(actions.slice(0, 2), ["kill:15", "kill:9"]);
        assert.sameMembers(actions.slice(2), ["die", "stop"], "in either order");
      }),
    ),
  },
  {
    name: "restarts as a stop and a start of the same container",
    suite: "runtime",
    needs: ["evidence"],
    mustPass: EVERYWHERE,
    run: scoped("restart", (made) =>
      Effect.gen(function* () {
        const engine = yield* Engine;
        const id = yield* running(made, "c");
        const first = yield* stateIs(id, { running: true });
        const events = yield* recordEvents(made, 4);
        yield* engine.stopContainer(id);
        yield* engine.startContainer(id);
        const seen = yield* Fiber.join(events);
        assert.isTrue(Arr.every(seen, (event) => event.id === id));
        const actions = actionsOf(seen);
        assert.deepStrictEqual(actions.slice(0, 1), ["kill:15"]);
        assert.sameMembers(actions.slice(1, 3), ["die", "stop"], "in either order");
        assert.deepStrictEqual(actions.slice(3), ["start"]);
        const second = yield* stateIs(id, { running: true, exitCode: 0 });
        assert.isTrue(nanosOf(second.startedAt) > nanosOf(first.startedAt), "a new run");
      }),
    ),
  },
  {
    name: "pauses only a running container, and refuses to unpause one not paused",
    suite: "runtime",
    needs: [],
    mustPass: EVERYWHERE,
    run: scoped("pause", (made) =>
      Effect.gen(function* () {
        const engine = yield* Engine;
        const id = yield* running(made, "c");
        yield* engine.pauseContainer(id);
        yield* stateIs(id, { status: "paused", running: true, paused: true });
        yield* refused("pause again", engine.pauseContainer(id), { _tag: "EngineConflict" });
        const mounters = yield* engine.listLiveMounters;
        assert.deepInclude(
          Arr.map(mounters, (each) => [each.id, each.state]),
          [id, "paused"],
        );

        yield* engine.unpauseContainer(id);
        yield* stateIs(id, { status: "running", running: true, paused: false });
        yield* refused("unpause again", engine.unpauseContainer(id), { _tag: "EngineConflict" });

        yield* engine.killContainer(id);
        yield* waited(id);
        yield* refused("pause exited", engine.pauseContainer(id), { _tag: "EngineConflict" });
        const after = yield* engine.listLiveMounters;
        assert.notInclude(
          Arr.map(after, (each) => each.id),
          id,
        );
      }),
    ),
  },
  {
    name: "stops a paused container by thawing it for its SIGTERM, and kills one frozen",
    suite: "runtime",
    needs: ["evidence"],
    mustPass: EVERYWHERE,
    run: scoped("paused-stop", (made) =>
      Effect.gen(function* () {
        const engine = yield* Engine;
        const stopped = yield* running(made, "stopped");
        const stopEvents = yield* recordEvents(made, 4, "pause");
        yield* engine.pauseContainer(stopped);
        yield* engine.stopContainer(stopped);
        const stopExit = yield* waited(stopped);
        assert.deepStrictEqual(stopExit, { exitCode: TERM_EXIT });
        yield* stateIs(stopped, { status: "exited", paused: false });
        const stopSeen = yield* Fiber.join(stopEvents);
        const stopActions = actionsOf(stopSeen);
        assert.deepStrictEqual(stopActions.slice(0, 2), ["kill:15", "unpause"]);
        assert.sameMembers(stopActions.slice(2), ["die", "stop"], "in either order");

        const killed = yield* running(made, "killed");
        const killEvents = yield* recordEvents(made, 2, "pause");
        yield* engine.pauseContainer(killed);
        yield* engine.killContainer(killed);
        const killExit = yield* waited(killed);
        assert.deepStrictEqual(killExit, { exitCode: KILL_EXIT });
        yield* stateIs(killed, { status: "exited", paused: false });
        // SIGKILL ends a frozen process without a thaw: no `unpause` this time.
        const killSeen = yield* Fiber.join(killEvents);
        const killActions = actionsOf(killSeen);
        assert.deepStrictEqual(killActions, ["kill:9", "die"]);
      }),
    ),
  },
  {
    name: "reports exit 137 and the OOM evidence for a run out of memory",
    suite: "runtime",
    needs: ["evidence"],
    mustPass: EVERYWHERE,
    run: scoped("oom", (made) =>
      Effect.gen(function* () {
        const engine = yield* Engine;
        const id = yield* create(made, "c", { memoryBytes: 16 * MiB });
        yield* engine.startContainer(id);
        const events = yield* recordEvents(made, "die");
        yield* made.subject.processes.exhaustMemory(id);
        const exit = yield* waited(id);
        assert.deepStrictEqual(exit, { exitCode: KILL_EXIT });
        const actions = yield* Effect.map(Fiber.join(events), actionsOf);
        yield* stateIs(id, { status: "exited", exitCode: KILL_EXIT, oomKilled: true });
        assert.deepStrictEqual(Arr.dedupe(actions), ["oom", "die"]);
      }),
    ),
  },
  {
    name: "starts an exited container again as a new run: exit code and OOMKilled cleared",
    suite: "runtime",
    needs: ["evidence"],
    mustPass: EVERYWHERE,
    run: scoped("rerun", (made) =>
      Effect.gen(function* () {
        const engine = yield* Engine;
        const id = yield* running(made, "c");
        yield* made.subject.processes.exit(id, 3);
        yield* waited(id);
        const first = yield* stateIs(id, { exitCode: 3 });
        yield* engine.startContainer(id);
        const second = yield* stateIs(id, {
          status: "running",
          exitCode: 0,
          oomKilled: false,
          finishedAt: null,
        });
        assert.isTrue(nanosOf(second.startedAt) > nanosOf(first.startedAt), "a later start");
      }),
    ),
  },
  {
    name: "keeps what a process printed on each stream, readable after it exited",
    suite: "runtime",
    needs: [],
    mustPass: EVERYWHERE,
    run: scoped("logs", (made) =>
      Effect.gen(function* () {
        const engine = yield* Engine;
        const id = yield* running(made, "c");
        yield* made.subject.processes.print(id, "stdout", "hello");
        yield* made.subject.processes.print(id, "stderr", "oops");
        yield* made.subject.processes.print(id, "stdout", "bye");
        yield* made.subject.processes.exit(id, 0);
        yield* waited(id);
        const chunks = yield* Stream.runCollect(engine.logs(id)).pipe(Effect.timeout(PATIENCE));
        assert.strictEqual(textOn(chunks, "stdout"), "hello\nbye\n");
        assert.strictEqual(textOn(chunks, "stderr"), "oops\n");
      }),
    ),
  },
  {
    name: "follows a running container's logs as it prints, and ends them with its exit",
    suite: "runtime",
    needs: [],
    mustPass: EVERYWHERE,
    run: scoped("follow", (made) =>
      Effect.gen(function* () {
        const engine = yield* Engine;
        const id = yield* running(made, "c");
        yield* made.subject.processes.print(id, "stdout", "before");
        const following = yield* engine
          .logs(id, { follow: true })
          .pipe(
            Stream.runCollect,
            Effect.timeout(PATIENCE),
            Effect.forkChild({ startImmediately: true }),
          );
        yield* made.subject.processes.print(id, "stdout", "during");
        yield* made.subject.processes.exit(id, 0);
        const chunks = yield* Fiber.join(following);
        assert.strictEqual(textOn(chunks, "stdout"), "before\nduring\n");

        const after = yield* engine
          .logs(id, { follow: true })
          .pipe(Stream.runCollect, Effect.timeout(PATIENCE));
        assert.strictEqual(
          textOn(after, "stdout"),
          "before\nduring\n",
          "an exited one ends at once",
        );
      }),
    ),
  },
  {
    name: "lets a process that ignores SIGTERM run out a grace of seconds, then kills it",
    suite: "runtime",
    needs: [],
    mustPass: REAL,
    run: scoped("grace-seconds", (made) =>
      Effect.gen(function* () {
        const engine = yield* Engine;
        const id = yield* running(made, "c");
        yield* made.subject.processes.ignoreTerm(id);
        const before = yield* Clock.currentTimeMillis;
        const stopping = yield* Effect.forkChild(engine.stopContainer(id, { timeoutSeconds: 4 }), {
          startImmediately: true,
        });
        // Read well inside the grace, so a slow engine is not mistaken for an early kill.
        yield* Effect.sleep("1 second");
        yield* stateIs(id, { running: true }, "still running within its grace");
        yield* Fiber.join(stopping);
        const after = yield* Clock.currentTimeMillis;
        assert.isAtLeast(after - before, 4000, "not killed before its grace ran out");
        assert.isBelow(after - before, 8000, "killed once the requested grace ran out");
        yield* stateIs(id, { running: false, exitCode: KILL_EXIT });
      }),
    ),
  },
  {
    name: "stops with the spec's signal over the image's STOPSIGNAL, and that over SIGTERM",
    suite: "runtime",
    needs: [],
    mustPass: REAL,
    run: scoped("stop-signal", (made) =>
      Effect.gen(function* () {
        const engine = yield* Engine;
        const image = yield* made.subject.fixtures.imageWith({ stopSignal: "SIGUSR1" });
        const stopped = Effect.fnUntraced(function* (name: string, options: SpecOptions) {
          const id = yield* running(made, name, options);
          yield* engine.stopContainer(id, { timeoutSeconds: 10 });
          const exit = yield* waited(id);
          return exit.exitCode;
        });
        const plain = yield* stopped("plain", {});
        const fromImage = yield* stopped("image", { image });
        const fromSpec = yield* stopped("spec", { image, stopSignal: "SIGUSR2" });
        assert.strictEqual(plain, TERM_EXIT, "SIGTERM by default");
        assert.strictEqual(fromImage, USR1_EXIT, "the image's");
        assert.strictEqual(fromSpec, USR2_EXIT, "the spec's");
      }),
    ),
  },
  {
    name: "refuses writes on a read-only mount, and lands others on the host as the container's user",
    suite: "runtime",
    needs: [],
    mustPass: REAL,
    run: scoped("binds", (made) =>
      Effect.gen(function* () {
        const dir = yield* made.subject.fixtures.hostDir;
        const id = yield* running(made, "c", {
          user: { uid: Ownership.containerUid(1000), gid: Ownership.containerGid(1001) },
          mounts: [
            { type: "folder", source: dir, target: "/rw" },
            { type: "folder", source: dir, target: "/ro", readOnly: true },
          ],
        });
        const wrote = yield* shell(id, "echo kept > /rw/kept && echo lost > /ro/lost");
        assert.notStrictEqual(wrote.exitCode, 0, "the read-only write fails");
        assert.include(wrote.stderr, "Read-only file system");
        const kept = yield* made.subject.observe.hostFile(`${dir}/kept`);
        assert.deepStrictEqual(kept, { uid: 1000, gid: 1001, text: "kept\n" });
        const lost = yield* made.subject.observe.hostFile(`${dir}/lost`);
        assert.isNull(lost);
      }),
    ),
  },
  {
    name: "mounts each tmpfs and /dev/shm with the size, mode and flags its policy resolves",
    suite: "runtime",
    needs: [],
    mustPass: REAL,
    run: scoped("tmpfs", (made) =>
      Effect.gen(function* () {
        const engine = yield* Engine;
        const options: SpecOptions = {
          tmpfs: [
            { path: "/scratch", sizeBytes: 8 * MiB, mode: FileMode.tmpfsOf(OWNER_AND_GROUP) },
          ],
          // Not the runtime's own 64 MiB default, so an engine ignoring it shows.
          shmSizeBytes: 24 * MiB,
        };
        const spec = yield* backendSpec(engine.installation, specOf(made, "c", options));
        const resolved = Policy.resolve(spec, {
          installation: engine.installation,
          lsm: "none",
        });
        const id = yield* running(made, "c", options);
        for (const tmpfs of resolved.tmpfs) {
          const found = yield* mountOptions(id, tmpfs.path);
          const expected = [
            `size=${tmpfs.bytes / 1024}k`,
            // The kernel lists a tmpfs mode only when it is not its default, 1777.
            ...(tmpfs.mode === TMPFS_DEFAULT_MODE ? [] : [`mode=${tmpfs.mode.toString(8)}`]),
            "nosuid",
            "nodev",
            ...(tmpfs.exec ? [] : ["noexec"]),
          ];
          assert.includeMembers(found, expected, tmpfs.path);
          if (tmpfs.exec) assert.notInclude(found, "noexec", tmpfs.path);
          if (tmpfs.mode === TMPFS_DEFAULT_MODE) {
            const modes = Arr.filter(found, Str.startsWith("mode="));
            assert.deepStrictEqual(modes, [], `${tmpfs.path}: the default 1777`);
          }
        }
        const shm = yield* mountOptions(id, "/dev/shm");
        assert.include(shm, `size=${resolved.shmBytes / 1024}k`);
      }),
    ),
  },
  {
    name: "mounts an image read-only, holding the image's files",
    suite: "runtime",
    needs: [],
    mustPass: REAL,
    run: scoped("image-mount", (made) =>
      Effect.gen(function* () {
        // Another image than the one it runs, as root: only the mount stands in the way.
        const id = yield* running(made, "c", {
          user: { uid: Ownership.containerUid(0), gid: Ownership.containerGid(0) },
          mounts: [{ type: "image", source: made.subject.otherImage, target: "/image" }],
        });
        const own = yield* shell(id, "cat /lib/apk/db/installed");
        const mounted = yield* shell(id, "cat /image/lib/apk/db/installed");
        assert.notInclude(own.stdout, "\nP:git\n", "the running image has no git");
        assert.include(mounted.stdout, "\nP:git\n", "the mounted image's own files");
        const wrote = yield* shell(id, "touch /image/written");
        assert.include(wrote.stderr, "Read-only file system", "the image mount refuses writes");
      }),
    ),
  },
  {
    name: "keeps a bound volume's directory and data when the volume is removed",
    suite: "runtime",
    needs: [],
    mustPass: REAL,
    run: scoped("bound-volume", (made) =>
      Effect.gen(function* () {
        const engine = yield* Engine;
        const dir = yield* made.subject.fixtures.hostDir;
        const name = `${made.subject.prefix}-${made.scope}`;
        yield* engine.createVolume({
          name,
          kind: "volume",
          labels: { ...tagOf(made), [Label.volume]: volumeId },
          device: dir,
        });
        const id = yield* running(made, "c", {
          mounts: [yield* mounted(engine, name)],
        });
        yield* shell(id, "echo kept > /data/kept");
        yield* engine.removeContainer(id, { force: true });
        yield* engine.removeVolume(name);
        const kept = yield* made.subject.observe.hostFile(`${dir}/kept`);
        assert.strictEqual(kept?.text, "kept\n");
      }),
    ),
  },
  {
    name: "confines every kind as resolved: no mount or user namespace, its capabilities, no_new_privs, seccomp and pids",
    suite: "runtime",
    needs: [],
    mustPass: REAL,
    run: scoped("confined", (made) =>
      Effect.gen(function* () {
        const engine = yield* Engine;
        // As root inside, so only the policy stands between the process and the host.
        const base = {
          labels: tagOf(made),
          image: made.subject.image,
          user: { uid: Ownership.containerUid(0), gid: Ownership.containerGid(0) },
          entrypoint: ["sh", "-c", PROGRAM],
          resources: { cpuMillis: 250, memoryBytes: 64 * MiB, pidsLimit: 32 },
          network: { mode: "none" },
        } as const;
        const named = (i: number) => `${made.subject.prefix}-${made.scope}-${i}`;
        const kinds = [
          { ...base, name: named(0), kind: "server", capAdd: ["NET_BIND_SERVICE"] },
          { ...base, name: named(1), kind: "installer" },
          { ...base, name: named(2), kind: "helper", readOnlyRootfs: true },
          { ...base, name: named(3), kind: "gateway", capAdd: ["NET_BIND_SERVICE"] },
          { ...base, name: named(4), kind: "builder" },
          { ...base, name: named(5), kind: "builder", userNamespaces: true },
        ] satisfies ReadonlyArray<ContainerCreateSpec>;
        for (const spec of kinds) {
          const what = `${spec.kind}${"userNamespaces" in spec && spec.userNamespaces === true ? " (nested)" : ""}`;
          const resolved = Policy.resolve(spec, { installation: engine.installation, lsm: "none" });
          const id = yield* engine.createContainer(spec);
          yield* engine.startContainer(id);
          yield* made.subject.processes.ready(id);
          const status = yield* shell(
            id,
            "grep -E '^(CapEff|CapBnd|NoNewPrivs|Seccomp):' /proc/self/status",
          );
          const hex = capabilityMask(resolved.capabilities);
          assert.strictEqual(
            status.stdout.replace(/[ \t]+/gu, " "),
            `CapEff: ${hex}\nCapBnd: ${hex}\nNoNewPrivs: ${resolved.noNewPrivileges ? 1 : 0}\nSeccomp: ${resolved.seccomp === "alloco" ? 2 : 0}\n`,
            what,
          );
          const root = yield* shell(id, "touch /written");
          assert.strictEqual(
            root.stderr.includes("Read-only file system"),
            resolved.rootfs.readOnly,
            `${what}: root: ${root.stderr}`,
          );
          const mount = yield* shell(id, "mkdir -p /tmp/m && mount -t tmpfs t /tmp/m");
          assert.notStrictEqual(mount.exitCode, 0, `${what}: mount`);
          if (!resolved.noNewPrivileges) continue;
          const unshare = yield* shell(
            id,
            "command -v unshare >/dev/null || exit 127; unshare -U true",
          );
          assert.notStrictEqual(unshare.exitCode, 127, "unshare is there to try");
          assert.notStrictEqual(unshare.exitCode, 0, `${what}: a nested user namespace`);
        }
        // Past its pids limit a fork fails inside, and the container lives on.
        const id = yield* running(made, "pids", { pidsLimit: 32 });
        const forked = yield* shell(id, PAST_PIDS);
        const sleeps = Str.trim(forked.stdout);
        assert.match(sleeps, /^\d+$/u, `a count of sleeps: ${forked.stdout}${forked.stderr}`);
        assert.isAbove(Number(sleeps), 0, "some forks ran");
        assert.isBelow(Number(sleeps), 32, "the rest were refused");
        yield* stateIs(id, { running: true }, "the container survives");
      }),
    ),
  },
  {
    name: "keeps a streamed container's output out of every log, while logging the others",
    suite: "runtime",
    needs: [],
    mustPass: REAL,
    run: scoped("streamed", (made) =>
      Effect.gen(function* () {
        const engine = yield* Engine;
        const logged = yield* running(made, "logged");
        const streamed = yield* running(made, "streamed", { streamsOutput: true });
        for (const id of [logged, streamed])
          yield* made.subject.processes.print(id, "stdout", "printed");
        const kept = yield* made.subject.observe.storedLog(logged);
        assert.include(kept ?? "", "printed", "the logged one is kept");
        const none = yield* made.subject.observe.storedLog(streamed);
        assert.isNull(none, "nothing persisted");
        const read = yield* engine.logs(streamed).pipe(Stream.runCollect, Effect.timeout(PATIENCE));
        assert.deepStrictEqual(read, []);
      }),
    ),
  },
  {
    name: "refuses to remove an image a container uses",
    suite: "runtime",
    needs: [],
    mustPass: REAL,
    run: scoped("image-in-use", (made) =>
      Effect.gen(function* () {
        const engine = yield* Engine;
        const image = yield* made.subject.fixtures.imageWith({});
        yield* create(made, "c", { image });
        yield* refused("in use", engine.removeImage(image), { _tag: "EngineConflict" });
        yield* engine.inspectImage(image);
      }),
    ),
  },
  {
    name: "fails a create without echoing a secret value back",
    suite: "runtime",
    needs: [],
    mustPass: REAL,
    run: scoped("secret", (made) =>
      Effect.gen(function* () {
        const engine = yield* Engine;
        const spec = specOf(made, "c", {
          env: { "": { secret: Redacted.make(SECRET), version: "1" } },
        });
        const failed = yield* engine.createContainer(spec).pipe(
          Effect.match({
            onFailure: (error) => error,
            onSuccess: () => assert.fail("the engine accepted a nameless variable"),
          }),
        );
        assert.strictEqual(failed._tag, "EngineBadRequest", failed.message);
        assert.notInclude(failed.message, SECRET);
        if (failed._tag === "EngineBadRequest") assert.notInclude(failed.detail, SECRET);
      }),
    ),
  },
  {
    name: "attaches to a container before it starts from its first byte, beside a log follower, and again after a restart",
    suite: "runtime",
    needs: [],
    mustPass: REAL,
    run: scoped("attach", (made) =>
      Effect.gen(function* () {
        const engine = yield* Engine;
        const id = yield* create(made, "c", {
          console: true,
          entrypoint: ["sh", "-c", 'echo first; while read -r line; do echo "got $line"; done'],
        });
        const session = yield* engine.attach(id);
        const attached = yield* Effect.forkChild(readUntil(session.output, "got ping\n"), {
          startImmediately: true,
        });
        yield* engine.startContainer(id);
        const following = yield* Effect.forkChild(
          readUntil(engine.logs(id, { follow: true }), "got ping\n"),
          { startImmediately: true },
        );
        yield* session.write(new TextEncoder().encode("ping\n"));
        const read = yield* Fiber.join(attached);
        const followed = yield* Fiber.join(following);
        assert.deepStrictEqual(read, Option.some("first\ngot ping\n"));
        assert.deepStrictEqual(followed, Option.some("first\ngot ping\n"));

        yield* engine.stopContainer(id, { timeoutSeconds: 1 });
        const again = yield* Effect.scoped(
          Effect.gen(function* () {
            const next = yield* engine.attach(id);
            const read = yield* Effect.forkChild(readUntil(next.output, "got pong\n"), {
              startImmediately: true,
            });
            yield* engine.startContainer(id);
            yield* next.write(new TextEncoder().encode("pong\n"));
            return yield* Fiber.join(read);
          }),
        );
        assert.deepStrictEqual(
          again,
          Option.some("first\ngot pong\n"),
          "a new run, read from its start",
        );
      }),
    ),
  },
];

export const cases: ReadonlyArray<Case> = [...apiCases, ...runtimeCases];
