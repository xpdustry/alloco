import { Exec, History } from "@alloco/contract";
import { assert, describe, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import { TestClock } from "effect/testing";

import * as TestAccess from "#access/TestAccess.ts";
import * as TestStore from "#store/TestStore.ts";
import { WriteSql } from "#store/WriteSql.ts";
import * as TestLifecycle from "#units/TestLifecycle.ts";
import * as UnitExec from "#units/UnitExec.ts";

import { answersProblem, as, bodyAs, harness, seed, signIn, testWith } from "./TestHttp.ts";

const encoder = new TextEncoder();
const stdout = (text: string) => ({ stream: "stdout", chunk: encoder.encode(text) }) as const;
const stderr = (text: string) => ({ stream: "stderr", chunk: encoder.encode(text) }) as const;

const Coded = Schema.Struct({ code: Schema.String });

type Script = Parameters<typeof TestLifecycle.scriptExec>[0];

const isKillCommand = (cmd: ReadonlyArray<string>) => cmd[2] === UnitExec.killCommand("")[2];

/** Runs `run` for each command; the killer ends what carries its marker and exits `killer`. */
const script = (run: Script, killer = 0) =>
  TestLifecycle.scriptExec((spec) =>
    isKillCommand(spec.cmd)
      ? { output: [], exitCode: killer, kills: spec.cmd[4] ?? "" }
      : run(spec),
  );

const isKiller = (ran: { readonly spec: { readonly cmd: ReadonlyArray<string> } }) =>
  isKillCommand(ran.spec.cmd);

const filedExecs = TestAccess.select`SELECT verb FROM history_entry WHERE verb = 'unit.exec'`;

const execs = TestLifecycle.execs;

/** A unit whose container runs, and the signed-in admin's cookie. */
const running = Effect.fn("ExecTest.running")(function* (world: TestLifecycle.World) {
  const http = yield* harness;
  const cookie = yield* signIn(http.send);
  const { first, second } = yield* seed(http.send, cookie, world.org);
  yield* TestLifecycle.desire(first.id);
  const start = yield* http.send(`/api/units/${first.id}/actions/start`, {
    method: "POST",
    cookie,
  });
  assert.strictEqual(start.status, 200);
  const container = yield* TestLifecycle.started(first.id);
  return { ...http, cookie, unit: first, stopped: second, container };
});

type Scene = Effect.Success<ReturnType<typeof running>>;

const exec = (scene: Scene, json: unknown, auth: { readonly bearer?: string } = {}) =>
  scene.send(`/api/units/${scene.unit.id}/exec`, {
    method: "POST",
    ...(auth.bearer === undefined ? { cookie: scene.cookie } : { bearer: auth.bearer }),
    json,
  });

const result = (scene: Scene, json: unknown) =>
  Effect.flatMap(exec(scene, json), (sent) => {
    assert.strictEqual(sent.status, 200);
    return as(Exec.ExecResult)(sent.json);
  });

const withRunning = testWith(running);

layer(TestStore.platform, { buildPerTest: true })("unit exec", (it) => {
  describe("POST /api/units/:unitId/exec", () => {
    it.effect(
      "runs the command in the unit's container, answers its output, and files it",
      withRunning(function* (scene) {
        yield* script(() => ({
          output: [stdout("hello "), stderr("careful\n"), stdout("world\n")],
          exitCode: 3,
        }));
        const answer = yield* result(scene, {
          cmd: ["psql", "-c", "select 1"],
          workdir: "/data",
          env: [{ key: "PGUSER", value: "postgres" }],
        });
        assert.deepStrictEqual(
          { ...answer, durationMs: 0 },
          {
            exitCode: 3,
            timedOut: false,
            stdout: "hello world\n",
            stderr: "careful\n",
            stdoutTruncated: false,
            stderrTruncated: false,
            killed: false,
            durationMs: 0,
          },
        );
        const [ran] = yield* execs;
        assert.strictEqual(ran?.id, scene.container);
        assert.deepStrictEqual(ran?.spec.cmd, ["psql", "-c", "select 1"]);
        assert.strictEqual(ran?.spec.workingDir, "/data");
        assert.strictEqual(ran?.spec.env?.[0], "PGUSER=postgres");
        assert.match(ran?.spec.env?.[1] ?? "", new RegExp(`^${UnitExec.MARKER}=`, "u"));

        const history = yield* scene
          .send(`/api/history?scope=unit:${scene.unit.id}`, { cookie: scene.cookie })
          .pipe(bodyAs(History.HistoryPage));
        const filed = Arr.findFirst(history.entries, (entry) => entry.verb === "unit.exec");
        assert.isTrue(filed._tag === "Some");
        if (filed._tag === "Some") {
          assert.deepStrictEqual(filed.value.detail, {
            program: "psql",
            args: 2,
            workdir: "/data",
            timeoutMs: Exec.EXEC_BOUNDS.timeoutMs.default,
            envKeys: "PGUSER",
          });
        }
      }),
    );

    it.effect(
      "refuses a unit that is not running, running and filing nothing",
      withRunning(function* (scene) {
        const refused = yield* scene.send.post(
          `/api/units/${scene.stopped.id}/exec`,
          scene.cookie,
          {
            cmd: ["true"],
          },
        );
        assert.strictEqual(refused.status, 409);
        const problem = yield* as(Coded)(refused.json);
        assert.strictEqual(problem.code, "unit_not_running");
        const none = yield* execs;
        assert.deepStrictEqual(none, []);
        const filed = yield* filedExecs;
        assert.deepStrictEqual(filed, []);
      }),
    );

    it.effect(
      "runs nothing for a malformed command, or where only recipes run",
      withRunning(function* (scene, { org }) {
        for (const json of [
          { cmd: [""] },
          { cmd: [] },
          { cmd: ["ls"], workdir: "data" },
          { cmd: ["ls"], timeoutMs: 600_001 },
        ]) {
          yield* answersProblem(exec(scene, json), 400);
        }
        yield* TestStore.write(
          WriteSql.use((sql) => sql`UPDATE organisation SET recipes_only = 1 WHERE id = ${org}`),
        );
        yield* answersProblem(exec(scene, { cmd: ["env"] }), 403);
        const none = yield* execs;
        assert.deepStrictEqual(none, []);
      }),
    );

    it.effect(
      "kills a command that outlives its time limit and answers what it printed",
      withRunning(function* (scene) {
        const ran = Deferred.makeUnsafe<void>();
        yield* script(() => {
          Deferred.doneUnsafe(ran, Effect.void);
          return { output: [stdout("started\n")], exitCode: null };
        });
        const pending = yield* Effect.forkChild(
          result(scene, { cmd: ["sleep", "infinity"], timeoutMs: 2_000 }),
        );
        yield* Deferred.await(ran);
        yield* TestClock.adjust("2 seconds");
        const answer = yield* Fiber.join(pending);
        assert.strictEqual(answer.timedOut, true);
        assert.strictEqual(answer.exitCode, null);
        assert.strictEqual(answer.killed, true);
        assert.strictEqual(answer.stdout, "started\n");
        const [first, kill] = yield* execs;
        const marker = first?.spec.env?.find((entry) => entry.startsWith(`${UnitExec.MARKER}=`));
        assert.deepStrictEqual(
          kill?.spec.cmd,
          UnitExec.killCommand(marker?.slice(UnitExec.MARKER.length + 1) ?? "no marker"),
        );
      }),
    );

    it.effect(
      "kills the command when the caller goes away before it ends",
      withRunning(function* (scene) {
        const ran = Deferred.makeUnsafe<void>();
        yield* script(() => {
          Deferred.doneUnsafe(ran, Effect.void);
          return { output: [], exitCode: null };
        });
        const pending = yield* Effect.forkChild(result(scene, { cmd: ["sleep", "infinity"] }));
        yield* Deferred.await(ran);
        yield* Fiber.interrupt(pending);
        const all = yield* execs;
        assert.strictEqual(Arr.filter(all, isKiller).length, 1);
      }),
    );

    it.effect(
      "kills a command the engine starts after its caller left, then frees its slot",
      withRunning(function* (scene) {
        const accepted = yield* Deferred.make<void>();
        let count = 0;
        yield* script(() => {
          count += 1;
          if (count < 2) return { output: [], exitCode: null };
          Deferred.doneUnsafe(accepted, Effect.void);
          return { output: [], exitCode: null, startsAfterInspects: 3 };
        });
        yield* Effect.forkChild(result(scene, { cmd: ["sleep", "infinity"] }));
        const late = yield* Effect.forkChild(result(scene, { cmd: ["sleep", "infinity"] }));
        yield* Deferred.await(accepted);
        const leaving = yield* Effect.forkChild(Fiber.interrupt(late));
        const held = yield* exec(scene, { cmd: ["true"] });
        assert.strictEqual(held.status, 409, "the late command still holds its slot");
        const waiting = yield* execs;
        assert.isEmpty(Arr.filter(waiting, isKiller));

        yield* TestClock.adjust("1 second");
        yield* Fiber.join(leaving);
        const all = yield* execs;
        assert.strictEqual(Arr.filter(all, isKiller).length, 1);
        assert.include(all[1]?.state, { running: false, exitCode: 137 });

        yield* script(() => ({ output: [], exitCode: 0 }));
        const admitted = yield* exec(scene, { cmd: ["true"] });
        assert.strictEqual(admitted.status, 200);
      }),
    );

    it.effect(
      "refuses a third command on a unit while two run, and admits one after",
      withRunning(function* (scene) {
        const started = yield* Deferred.make<void>();
        let count = 0;
        yield* script(() => {
          count += 1;
          if (count === 2) Deferred.doneUnsafe(started, Effect.void);
          return { output: [], exitCode: null };
        });
        const first = yield* Effect.forkChild(result(scene, { cmd: ["sleep", "infinity"] }));
        yield* Effect.forkChild(result(scene, { cmd: ["sleep", "infinity"] }));
        yield* Deferred.await(started);
        const refused = yield* exec(scene, { cmd: ["true"] });
        assert.strictEqual(refused.status, 409);
        const problem = yield* as(Coded)(refused.json);
        assert.strictEqual(problem.code, "exec_limit");
        const ran = yield* execs;
        assert.strictEqual(Arr.filter(ran, (one) => !isKiller(one)).length, 2);

        yield* Fiber.interrupt(first);
        yield* script(() => ({ output: [], exitCode: 0 }));
        const admitted = yield* exec(scene, { cmd: ["true"] });
        assert.strictEqual(admitted.status, 200);
      }),
    );

    it.effect(
      "rejects the reserved marker variable before running or filing anything",
      withRunning(function* (scene) {
        const refused = yield* exec(scene, {
          cmd: ["env"],
          env: [{ key: UnitExec.MARKER, value: "someone-else" }],
        });
        assert.strictEqual(refused.status, 422);
        const problem = yield* as(Coded)(refused.json);
        assert.strictEqual(problem.code, "invalid_exec");
        const none = yield* execs;
        assert.deepStrictEqual(none, []);
        const filed = yield* filedExecs;
        assert.deepStrictEqual(filed, []);
      }),
    );

    it.effect(
      "answers 422 for a program the container cannot run",
      withRunning(function* (scene) {
        yield* script(() => ({ output: [], exitCode: null, refused: "not in $PATH" }));
        const refused = yield* exec(scene, { cmd: ["sh"] });
        assert.strictEqual(refused.status, 422);
        assert.strictEqual((yield* as(Coded)(refused.json)).code, "invalid_exec");
      }),
    );

    it.effect(
      "keeps the first maxOutputBytes of each stream and says it dropped the rest",
      withRunning(function* (scene) {
        yield* script(() => ({
          output: [stdout("a".repeat(1000)), stdout("b".repeat(1000)), stderr("short")],
          exitCode: 0,
        }));
        const answer = yield* result(scene, { cmd: ["cat", "big"], maxOutputBytes: 1_500 });
        assert.strictEqual(answer.stdout, `${"a".repeat(1000)}${"b".repeat(500)}`);
        assert.strictEqual(answer.stdoutTruncated, true);
        assert.strictEqual(answer.stderr, "short");
        assert.strictEqual(answer.stderrTruncated, false);
        assert.strictEqual(answer.exitCode, 0);
      }),
    );

    it.effect(
      "refuses exec when the recorded container is gone even if a stray runs under its name",
      withRunning(function* (scene) {
        yield* TestLifecycle.replaceWithStray(scene.unit.id, scene.container);
        const refused = yield* exec(scene, { cmd: ["echo", "stray"] });
        assert.strictEqual(refused.status, 409);
        const none = yield* execs;
        assert.deepStrictEqual(none, []);
      }),
    );
  });
});
