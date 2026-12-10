import { Access, Exec, History } from "@alloco/contract";
import { assert, describe, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import { SqlClient } from "effect/sql";
import { TestClock } from "effect/testing";

import * as TestAccess from "#access/TestAccess.ts";
import * as TestLifecycle from "#lifecycle/TestLifecycle.ts";
import * as UnitExec from "#lifecycle/UnitExec.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import * as TestStore from "#store/TestStore.ts";

import { answersProblem, as, Created, harness, seed, signIn } from "./TestHttp.ts";

const encoder = new TextEncoder();
const stdout = (text: string) => ({ stream: "stdout", chunk: encoder.encode(text) }) as const;
const stderr = (text: string) => ({ stream: "stderr", chunk: encoder.encode(text) }) as const;

const Coded = Schema.Struct({ code: Schema.String });

type Script = Parameters<typeof TestLifecycle.scriptExec>[0];

/** Runs `run` for each command; the killer ends what carries its marker and exits `killer`. */
const script = (run: Script, killer = 0) =>
  TestLifecycle.scriptExec((spec) =>
    spec.cmd[2] === UnitExec.KILL_SCRIPT
      ? { output: [], exitCode: killer, kills: `${UnitExec.MARKER}=${spec.cmd[4] ?? ""}` }
      : run(spec),
  );

const isKiller = (ran: { readonly spec: { readonly cmd: ReadonlyArray<string> } }) =>
  ran.spec.cmd[2] === UnitExec.KILL_SCRIPT;

const filedExecs = TestAccess.select`SELECT verb FROM history_entry WHERE verb = 'unit.exec'`;

const execs = TestLifecycle.execs;

/** A unit whose container runs, and the signed-in admin's cookie. */
const running = Effect.fn("ExecTest.running")(function* (world: TestLifecycle.World) {
  const http = yield* harness;
  const cookie = yield* signIn(http.send);
  const { first, second } = yield* seed(http.send, cookie, world.org);
  yield* TestLifecycle.desire(first.id);
  const start = yield* http.send(`/v1/units/${first.id}/actions/start`, {
    method: "POST",
    cookie,
  });
  assert.strictEqual(start.status, 200);
  const container = yield* TestLifecycle.started(first.id);
  return { ...http, cookie, unit: first, stopped: second, container };
});

type Scene = Effect.Success<ReturnType<typeof running>>;

const exec = (scene: Scene, json: unknown, auth: { readonly bearer?: string } = {}) =>
  scene.send(`/v1/units/${scene.unit.id}/exec`, {
    method: "POST",
    ...(auth.bearer === undefined ? { cookie: scene.cookie } : { bearer: auth.bearer }),
    json,
  });

const result = (scene: Scene, json: unknown) =>
  Effect.flatMap(exec(scene, json), (sent) => {
    assert.strictEqual(sent.status, 200);
    return as(Exec.ExecResult)(sent.json);
  });

const mint = (scene: Scene, org: Access.Scope, roleId: typeof Access.OWNER_ROLE_ID) =>
  scene
    .send("/v1/me/tokens", {
      method: "POST",
      cookie: scene.cookie,
      json: { name: "agent", grants: [{ scope: org, roleId }] },
    })
    .pipe(Effect.flatMap((sent) => as(Created)(sent.json)));

layer(TestStore.platform, { buildPerTest: true })("unit exec", (it) => {
  describe("POST /v1/units/:unitId/exec", () => {
    it.effect("runs the command in the unit's container, answers its output, and files it", () =>
      TestLifecycle.world((world) =>
        Effect.gen(function* () {
          const scene = yield* running(world);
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
            .send(`/v1/history?scope=unit:${scene.unit.id}`, { cookie: scene.cookie })
            .pipe(Effect.flatMap((sent) => as(History.HistoryPage)(sent.json)));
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
      ),
    );

    it.effect("refuses a unit that is not running, running and filing nothing", () =>
      TestLifecycle.world((world) =>
        Effect.gen(function* () {
          const scene = yield* running(world);
          const refused = yield* scene.send(`/v1/units/${scene.stopped.id}/exec`, {
            method: "POST",
            cookie: scene.cookie,
            json: { cmd: ["true"] },
          });
          assert.strictEqual(refused.status, 409);
          const problem = yield* as(Coded)(refused.json);
          assert.strictEqual(problem.code, "unit_not_running");
          const none = yield* execs;
          assert.deepStrictEqual(none, []);
          const filed = yield* filedExecs;
          assert.deepStrictEqual(filed, []);
        }),
      ),
    );

    it.effect("kills a command that outlives its time limit and answers what it printed", () =>
      TestLifecycle.world((world) =>
        Effect.gen(function* () {
          const scene = yield* running(world);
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
          assert.deepStrictEqual(kill?.spec.cmd, [
            "/bin/sh",
            "-c",
            UnitExec.KILL_SCRIPT,
            "sh",
            marker?.slice(UnitExec.MARKER.length + 1) ?? "no marker",
          ]);
        }),
      ),
    );

    it.effect("says a timed-out command may still run when the killer fails", () =>
      TestLifecycle.world((world) =>
        Effect.gen(function* () {
          const scene = yield* running(world);
          const ran = Deferred.makeUnsafe<void>();
          yield* script(() => {
            Deferred.doneUnsafe(ran, Effect.void);
            return { output: [], exitCode: null };
          }, 127);
          const pending = yield* Effect.forkChild(
            result(scene, { cmd: ["sleep", "infinity"], timeoutMs: 1_000 }),
          );
          yield* Deferred.await(ran);
          yield* TestClock.adjust("1 second");
          const answer = yield* Fiber.join(pending);
          assert.strictEqual(answer.timedOut, true);
          assert.strictEqual(answer.killed, false);
        }),
      ),
    );

    it.effect("kills the command when the caller goes away before it ends", () =>
      TestLifecycle.world((world) =>
        Effect.gen(function* () {
          const scene = yield* running(world);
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
      ),
    );

    it.effect("kills a command Docker starts after its caller left, then frees its slot", () =>
      TestLifecycle.world((world) =>
        Effect.gen(function* () {
          const scene = yield* running(world);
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
      ),
    );

    it.effect(
      "says a timed-out command Docker never started may still run, and frees its slot",
      () =>
        TestLifecycle.world((world) =>
          Effect.gen(function* () {
            const scene = yield* running(world);
            for (let round = 0; round < Exec.EXEC_BOUNDS.perUnit; round++) {
              const ran = Deferred.makeUnsafe<void>();
              yield* script(() => {
                Deferred.doneUnsafe(ran, Effect.void);
                return {
                  output: [],
                  exitCode: null,
                  startsAfterInspects: Infinity,
                  startsIdle: true,
                };
              });
              const pending = yield* Effect.forkChild(
                result(scene, { cmd: ["sleep", "infinity"], timeoutMs: 1_000 }),
              );
              yield* Deferred.await(ran);
              yield* TestClock.adjust("10 seconds");
              const answer = yield* Fiber.join(pending);
              assert.strictEqual(answer.timedOut, true);
              assert.strictEqual(answer.killed, false);
            }
            yield* script(() => ({ output: [], exitCode: 0 }));
            const admitted = yield* exec(scene, { cmd: ["true"] });
            assert.strictEqual(admitted.status, 200);
          }),
        ),
    );

    it.effect("bounds the wait for a timed-out command's process by time, inspects included", () =>
      TestLifecycle.world((world) =>
        Effect.gen(function* () {
          const scene = yield* running(world);
          const ran = Deferred.makeUnsafe<void>();
          yield* script(() => {
            Deferred.doneUnsafe(ran, Effect.void);
            return {
              output: [],
              exitCode: null,
              startsAfterInspects: Infinity,
              inspectTakes: "1 second",
            };
          });
          const pending = yield* Effect.forkChild(
            result(scene, { cmd: ["sleep", "infinity"], timeoutMs: 1_000 }),
          );
          yield* Deferred.await(ran);
          // 1 s to time out, then at most 5 s for a process and 1 s for the exec to end.
          yield* TestClock.adjust("8 seconds");
          assert.isDefined(pending.pollUnsafe(), "cleanup still holds the command");
          const answer = yield* Fiber.join(pending);
          assert.strictEqual(answer.timedOut, true);
          assert.strictEqual(answer.killed, false);
          assert.isAtMost(answer.durationMs, 8_000);
        }),
      ),
    );

    it.effect("refuses a third command on a unit while two run, and admits one after", () =>
      TestLifecycle.world((world) =>
        Effect.gen(function* () {
          const scene = yield* running(world);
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
      ),
    );

    it.effect("rejects the reserved marker variable before running or filing anything", () =>
      TestLifecycle.world((world) =>
        Effect.gen(function* () {
          const scene = yield* running(world);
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
      ),
    );

    it.effect("refuses everyone in an organisation that only runs recipes", () =>
      TestLifecycle.world((world) =>
        Effect.gen(function* () {
          const scene = yield* running(world);
          const commits = yield* CommitCoordinator;
          yield* commits.commit(
            SqlClient.SqlClient.use((sql) =>
              Effect.as(sql`UPDATE organisation SET recipes_only = 1 WHERE id = ${world.org}`, {
                result: undefined,
              }),
            ),
          );
          const refused = yield* exec(scene, { cmd: ["env"] });
          assert.strictEqual(refused.status, 403);
          const none = yield* execs;
          assert.deepStrictEqual(none, []);
        }),
      ),
    );

    it.effect("keeps the first maxOutputBytes of each stream and says it dropped the rest", () =>
      TestLifecycle.world((world) =>
        Effect.gen(function* () {
          const scene = yield* running(world);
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
      ),
    );

    it.effect("refuses a token without Configuration write, and runs for one with it", () =>
      TestLifecycle.world((world) =>
        Effect.gen(function* () {
          const scene = yield* running(world);
          const operator = yield* mint(scene, Access.orgScope(world.org), Access.OPERATOR_ROLE_ID);
          const refused = yield* exec(scene, { cmd: ["env"] }, { bearer: operator.secret });
          assert.strictEqual(refused.status, 403);
          const none = yield* execs;
          assert.deepStrictEqual(none, []);

          const host = yield* mint(scene, Access.orgScope(world.org), Access.HOST_ROLE_ID);
          const sent = yield* exec(scene, { cmd: ["env"] }, { bearer: host.secret });
          assert.strictEqual(sent.status, 200);
        }),
      ),
    );

    it.effect("rejects an empty program and a relative workdir before running anything", () =>
      TestLifecycle.world((world) =>
        Effect.gen(function* () {
          const scene = yield* running(world);
          yield* answersProblem(exec(scene, { cmd: [""] }), 400);
          yield* answersProblem(exec(scene, { cmd: [] }), 400);
          yield* answersProblem(exec(scene, { cmd: ["ls"], workdir: "data" }), 400);
          yield* answersProblem(exec(scene, { cmd: ["ls"], timeoutMs: 600_001 }), 400);
          const none = yield* execs;
          assert.deepStrictEqual(none, []);
        }),
      ),
    );
  });
});
