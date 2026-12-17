/** Shared `Engine` conformance suite run against `FakeEngine` (`Conformance.test.ts`) and live Docker (`Conformance.docker.test.ts`). */
import { Ownership } from "@alloco/contract";
import { assert } from "@effect/vitest";
import * as Arr from "effect/Array";
import type * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { Engine } from "./Engine.ts";
import type { EngineFailure } from "./Errors.ts";
import { Label, type Labels } from "./Labels.ts";
import type {
  ContainerCreateSpec,
  ContainerId,
  ContainerInspect,
  EngineEvent,
  Mount,
  OutputChunk,
} from "./Objects.ts";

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
  /** The daemon's own inspection and event history through the first die. */
  readonly reportedOom: (id: ContainerId) => Effect.Effect<{
    readonly oomKilled: boolean;
    readonly actions: ReadonlyArray<string>;
  }>;
  /** `docker restart` by hand. */
  readonly restart: (id: ContainerId) => Effect.Effect<void>;
}

export interface Subject {
  readonly image: string;
  readonly prefix: string;
  readonly processes: Processes;
}

export const CONTROL_FILE = "/tmp/conformance";

const PROGRAM = `trap 'exit 143' TERM
while :; do
  if [ -e ${CONTROL_FILE} ]; then
    read -r verb arg < ${CONTROL_FILE}
    rm -f ${CONTROL_FILE}
    case "$verb" in
      ready) ;;
      exit) exit "$arg" ;;
      ignore) trap '' TERM ;;
      stdout) echo "$arg" ;;
      stderr) echo "$arg" >&2 ;;
      hog) hog=$(head -c 268435456 /dev/zero | tr '\\0' a) ;;
    esac
  fi
  sleep 0.05
done`;

const MiB = 1024 * 1024;
const ABSENT_IMAGE = "alloco.invalid/conformance-absent:never";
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

const specOf = (
  made: Made,
  name: string,
  options: { readonly mounts?: ReadonlyArray<Mount>; readonly memoryBytes?: number } = {},
): ContainerCreateSpec => ({
  name: `${made.subject.prefix}-${made.scope}-${name}`,
  kind: "server",
  labels: tagOf(made),
  image: made.subject.image,
  user: { uid: Ownership.containerUid(1000), gid: Ownership.containerGid(1000) },
  entrypoint: ["sh", "-c", PROGRAM],
  resources: { cpuMillis: 250, memoryBytes: options.memoryBytes ?? 64 * MiB },
  network: { mode: "none" },
  ...(options.mounts === undefined ? {} : { mounts: options.mounts }),
});

const create = Effect.fnUntraced(function* (
  made: Made,
  name: string,
  options?: Parameters<typeof specOf>[2],
) {
  const engine = yield* Engine;
  return yield* engine.createContainer(specOf(made, name, options));
});

const running = Effect.fnUntraced(function* (made: Made, name: string) {
  const engine = yield* Engine;
  const id = yield* create(made, name);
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
const recordEvents = Effect.fnUntraced(function* (made: Made, count: number | "die") {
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

// Parse RFC 3339 to epoch nanoseconds: `Date.parse` truncates to ms and Docker omits trailing fractional zeros.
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

type CaseError = EngineFailure | Cause.TimeoutError;

export interface Case {
  readonly name: string;
  readonly run: (subject: Subject) => Effect.Effect<void, CaseError, Engine>;
}

const scoped =
  (scope: string, body: (made: Made) => Effect.Effect<void, CaseError, Engine | Scope.Scope>) =>
  (subject: Subject) =>
    Effect.scoped(body({ subject, scope }));

export const cases: ReadonlyArray<Case> = [
  {
    name: "refuses a create whose image the engine lacks, and pulls nothing",
    run: scoped("absent", (made) =>
      Effect.gen(function* () {
        const engine = yield* Engine;
        const spec = { ...specOf(made, "c"), image: ABSENT_IMAGE };
        yield* refused("create", engine.createContainer(spec), {
          _tag: "EngineNotFound",
          kind: "image",
        });
        const listed = yield* engine.listContainers(tagOf(made));
        assert.deepStrictEqual(listed, []);
        yield* refused("inspect", engine.inspectImage(ABSENT_IMAGE), { _tag: "EngineNotFound" });
      }),
    ),
  },
  {
    name: "refuses a name already taken, and frees it with the container's removal",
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
    name: "reports a process's own exit: its code, its finish time and its die event",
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
    name: "names when the daemon started: before any run it starts, after every run it ended",
    run: scoped("daemon", (made) =>
      Effect.gen(function* () {
        const engine = yield* Engine;
        const before = yield* engine.info;
        assert.isNotNull(before.daemonStartedAt, "the default bridge network says when");
        const id = yield* running(made, "c");
        const state = yield* stateIs(id, { running: true });
        assert.isTrue(
          nanosOf(before.daemonStartedAt) < nanosOf(state.startedAt),
          "a run starts after the daemon did",
        );
        const after = yield* engine.info;
        assert.strictEqual(after.daemonStartedAt, before.daemonStartedAt, "until it restarts");
      }),
    ),
  },
  {
    name: "replays what happened since a time before what happens next",
    run: scoped("since", (made) =>
      Effect.gen(function* () {
        const engine = yield* Engine;
        const id = yield* running(made, "c");
        const state = yield* stateIs(id, { running: true });
        yield* engine.stopContainer(id, { timeoutSeconds: 1 });
        yield* waited(id);
        const stream = yield* engine.events({
          type: ["container"],
          event: ["start", "die"],
          labels: tagOf(made),
          since: nanosOf(state.startedAt) - 1_000_000_000n,
        });
        const replayed = yield* stream.pipe(
          Stream.take(2),
          Stream.runCollect,
          Effect.timeout(PATIENCE),
        );
        assert.deepStrictEqual(actionsOf(replayed), ["start", "die"]);
      }),
    ),
  },
  {
    name: "kills with SIGKILL by default, reported as signal 9 and exit 137, once",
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
    name: "reports a stop as create, start, kill, die and stop, then destroy, in that order",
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
        // Docker publishes `die` and `stop` from two goroutines: either may come first.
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
        // alloco judges a run by what Docker said between its StartedAt and its `die`.
        assert.isTrue(at("start") >= startedAt, "start at or after StartedAt");
        // Not bounded by FinishedAt: Docker logs `kill` once the signal is sent, and a process quick
        // to exit has ended by then. The container's lock keeps that `kill` before the `die`.
        assert.isTrue(at("kill") >= startedAt && at("kill") <= at("die"), "kill within the run");
        assert.isTrue(at("die") >= finishedAt, "die at or after FinishedAt");
      }),
    ),
  },
  {
    name: "restarts by hand as a stop and a start of the same container, then says so",
    run: scoped("restart", (made) =>
      Effect.gen(function* () {
        const id = yield* running(made, "c");
        const first = yield* stateIs(id, { running: true });
        const events = yield* recordEvents(made, 5);
        yield* made.subject.processes.restart(id);
        const seen = yield* Fiber.join(events);
        assert.isTrue(Arr.every(seen, (event) => event.id === id));
        const actions = actionsOf(seen);
        assert.deepStrictEqual(actions.slice(0, 1), ["kill:15"]);
        assert.sameMembers(actions.slice(1, 3), ["die", "stop"], "in either order");
        assert.deepStrictEqual(actions.slice(3), ["start", "restart"]);
        const second = yield* stateIs(id, { running: true, exitCode: 0 });
        assert.isTrue(nanosOf(second.startedAt) > nanosOf(first.startedAt), "a new run");
      }),
    ),
  },
  {
    name: "pauses only a running container, and refuses to unpause one not paused with a 500",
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
        // Not a 409: moby answers an unpause of a container not paused with a plain 500.
        yield* refused("unpause again", engine.unpauseContainer(id), {
          _tag: "EngineError",
          status: 500,
        });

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
    run: scoped("paused-stop", (made) =>
      Effect.gen(function* () {
        const engine = yield* Engine;
        const stopped = yield* running(made, "stopped");
        yield* engine.pauseContainer(stopped);
        const stopEvents = yield* recordEvents(made, 4);
        yield* engine.stopContainer(stopped);
        const stopExit = yield* waited(stopped);
        assert.deepStrictEqual(stopExit, { exitCode: TERM_EXIT });
        yield* stateIs(stopped, { status: "exited", paused: false });
        // The signal waits in the frozen cgroup; Docker thaws it to deliver it.
        const stopSeen = yield* Fiber.join(stopEvents);
        const stopActions = actionsOf(stopSeen);
        assert.deepStrictEqual(stopActions.slice(0, 2), ["kill:15", "unpause"]);
        assert.sameMembers(stopActions.slice(2), ["die", "stop"], "in either order");

        const killed = yield* running(made, "killed");
        yield* engine.pauseContainer(killed);
        const killEvents = yield* recordEvents(made, 2);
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
    name: "reports exit 137 and preserves the daemon's OOM evidence",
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
        const reported = yield* made.subject.processes.reportedOom(id);
        yield* stateIs(id, {
          status: "exited",
          exitCode: KILL_EXIT,
          oomKilled: reported.oomKilled,
        });
        assert.deepStrictEqual(actions, reported.actions);
      }),
    ),
  },
  {
    name: "starts an exited container again as a new run: exit code and OOMKilled cleared",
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
          finishedAt: first.finishedAt,
        });
        assert.isTrue(nanosOf(second.startedAt) > nanosOf(first.startedAt), "a later start");
      }),
    ),
  },
  {
    name: "makes a named volume a create mounts and nobody made, empty and unlabelled",
    run: scoped("auto-volume", (made) =>
      Effect.gen(function* () {
        const engine = yield* Engine;
        const name = `${made.subject.prefix}-${made.scope}`;
        yield* create(made, "c", { mounts: [{ type: "volume", name, target: "/data" }] });
        yield* refused("inspect", engine.inspectVolume(name), { _tag: "EngineNotFound" });
        yield* refused("create over it", engine.createVolume({ name, kind: "volume" }), {
          _tag: "EngineConflict",
        });
      }),
    ),
  },
  {
    name: "refuses to remove a volume any container mounts, even one never started",
    run: scoped("volume-in-use", (made) =>
      Effect.gen(function* () {
        const engine = yield* Engine;
        const name = `${made.subject.prefix}-${made.scope}`;
        const spec = { name, kind: "volume", labels: tagOf(made) } as const;
        const volume = yield* engine.createVolume(spec);
        assert.strictEqual(volume.name, name);
        const again = yield* engine.createVolume(spec);
        assert.deepStrictEqual(again, volume, "creating it again answers the same volume");
        const id = yield* create(made, "c", {
          mounts: [{ type: "volume", name, target: "/data" }],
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
    name: "keeps what a process printed on each stream, readable after it exited",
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
];
