import { Access, Catalog, Runtime } from "@alloco/contract";
import { assert, describe, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as PubSub from "effect/PubSub";
import { SqlClient } from "effect/sql";
import { TestClock } from "effect/testing";

import { ConsoleBroker } from "#console/ConsoleBroker.ts";
import * as TestLifecycle from "#lifecycle/TestLifecycle.ts";
import { type Activity, UnitReconciler } from "#lifecycle/UnitReconciler.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import * as TestStore from "#store/TestStore.ts";

import {
  answers,
  answersProblem,
  as,
  harness,
  inviteBob,
  makeVolume,
  seed,
  signIn,
} from "./TestHttp.ts";

const decodeSnapshot = as(Catalog.UnitSnapshot);
const decodeList = as(Catalog.UnitList);
const decodeRuns = as(Runtime.UnitRunList);
const decodeLogs = as(Runtime.RunLogs);

const awaitActivity = (
  subscription: PubSub.Subscription<Activity>,
  tag: Activity["_tag"],
): Effect.Effect<Activity> =>
  PubSub.take(subscription).pipe(
    Effect.filterOrElse(
      (activity) => activity._tag === tag,
      () => awaitActivity(subscription, tag),
    ),
  );

/** Sees servers run, reads nothing of how they are configured. */
const WATCHER = {
  name: "Watcher",
  levels: {
    console: "none",
    power: "read",
    data: "none",
    config: "none",
    network: "none",
    access: "none",
    node: "none",
  },
};

const CONSOLE_ONLY = {
  name: "Console",
  levels: {
    console: "write",
    power: "read",
    data: "none",
    config: "none",
    network: "read",
    access: "none",
    node: "none",
  },
};

layer(TestStore.platform, { buildPerTest: true })("unit detail", (it) => {
  describe("GET /v1/units/:unitId", () => {
    it.effect("reads back the saved process, pinned image, mounts and the last run", () =>
      TestLifecycle.world(({ org }) =>
        Effect.gen(function* () {
          const { send } = yield* harness;
          const cookie = yield* signIn(send);
          const { project, first } = yield* seed(send, cookie, org);

          const bare = yield* send(`/v1/units/${first.id}`, { cookie }).pipe(
            Effect.flatMap((sent) => decodeSnapshot(sent.json)),
          );
          assert.deepStrictEqual(bare.unit.config, {
            process: null,
            pinnedRecipeRevisionId: null,
            mounts: [],
            pendingRestart: false,
          });
          assert.deepStrictEqual(bare.unit.runtime, {
            cause: null,
            runId: null,
            startedAt: null,
            observedAt: null,
          });

          const volume = yield* makeVolume(send, cookie, project.id, "world");
          yield* TestLifecycle.desire(first.id);
          yield* TestLifecycle.mount(first.id, volume.id, "/data");
          const { unit } = yield* send(`/v1/units/${first.id}`, { cookie }).pipe(
            Effect.flatMap((sent) => decodeSnapshot(sent.json)),
          );
          const process: unknown = unit.config?.process;
          assert.deepStrictEqual(process, {
            image: "registry.example/paper:1.21",
            buildId: null,
            imageDigest: "registry.example/paper@sha256:abc",
            user: { uid: 1000, gid: 1000 },
            runsAs: { uid: 1000, gid: 1000 },
            entrypoint: null,
            cmd: ["java", "-jar", "paper.jar"],
            workingDir: "/data",
            console: true,
            stopGraceSeconds: 30,
            tmpfs: [],
            capAdd: [],
            shmSizeBytes: null,
          });
          assert.deepStrictEqual(unit.config?.mounts, [
            { volumeId: volume.id, volumeName: "world", target: "/data", readOnly: false },
          ]);

          yield* answers(
            send(`/v1/units/${first.id}/actions/start`, { method: "POST", cookie }),
            200,
          );
          yield* TestLifecycle.started(first.id);
          const ran = yield* send(`/v1/units/${first.id}`, { cookie }).pipe(
            Effect.flatMap((sent) => decodeSnapshot(sent.json)),
          );
          assert.strictEqual(ran.unit.observedState, "running");
          assert.match(ran.unit.runtime.runId ?? "", /^run_/u);
          assert.isNotNull(ran.unit.runtime.observedAt);
          assert.isNotNull(ran.unit.runtime.startedAt);
          assert.isFalse(ran.unit.config?.pendingRestart);

          yield* answers(
            send(`/v1/units/${first.id}/actions/restart`, { method: "POST", cookie }),
            200,
          );
          yield* TestLifecycle.started(first.id);
          const again = yield* send(`/v1/units/${first.id}`, { cookie }).pipe(
            Effect.flatMap((sent) => decodeSnapshot(sent.json)),
          );
          assert.notStrictEqual(again.unit.runtime.runId, ran.unit.runtime.runId);
          assert.isNotNull(again.unit.runtime.startedAt);
        }),
      ),
    );

    it.effect("keeps the configuration from whoever cannot read it, in a list too", () =>
      TestLifecycle.world(({ org }) =>
        Effect.gen(function* () {
          const { send } = yield* harness;
          const cookie = yield* signIn(send);
          const { project, first } = yield* seed(send, cookie, org);
          yield* TestLifecycle.desire(first.id);
          const role = yield* send(`/v1/orgs/${org}/roles`, {
            method: "POST",
            cookie,
            json: WATCHER,
          }).pipe(Effect.flatMap((sent) => as(Access.Role)(sent.json)));
          yield* inviteBob(send, cookie, Access.projectScope(project.id), role.id);
          const bob = yield* signIn(send, "bob");

          const seen = yield* send(`/v1/units/${first.id}`, { cookie: bob }).pipe(
            Effect.flatMap((sent) => decodeSnapshot(sent.json)),
          );
          assert.strictEqual(seen.unit.id, first.id);
          assert.isNull(seen.unit.config);
          const listed = yield* send(`/v1/projects/${project.id}/units`, { cookie: bob }).pipe(
            Effect.flatMap((sent) => decodeList(sent.json)),
          );
          assert.lengthOf(listed.units, 2);
          assert.isTrue(Arr.every(listed.units, (unit) => unit.config === null));

          const mine = yield* send(`/v1/projects/${project.id}/units`, { cookie }).pipe(
            Effect.flatMap((sent) => decodeList(sent.json)),
          );
          assert.isTrue(Arr.every(mine.units, (unit) => unit.config !== null));
        }),
      ),
    );
  });

  describe("GET /v1/projects/:projectId for whoever reaches it", () => {
    it.effect("shows a console-only member the project and their server, nothing more", () =>
      TestLifecycle.world(({ org }) =>
        Effect.gen(function* () {
          const { send } = yield* harness;
          const cookie = yield* signIn(send);
          const { project, first } = yield* seed(send, cookie, org);
          const other = yield* send(`/v1/orgs/${org}/projects`, {
            method: "POST",
            cookie,
            json: { name: "elsewhere" },
          }).pipe(Effect.flatMap((sent) => as(Catalog.Project)(sent.json)));
          const role = yield* send(`/v1/orgs/${org}/roles`, {
            method: "POST",
            cookie,
            json: CONSOLE_ONLY,
          }).pipe(Effect.flatMap((sent) => as(Access.Role)(sent.json)));
          yield* inviteBob(send, cookie, Access.unitScope(first.id), role.id);
          const bob = yield* signIn(send, "bob");

          const seen = yield* send(`/v1/projects/${project.id}`, { cookie: bob }).pipe(
            Effect.flatMap((sent) => as(Catalog.ProjectSnapshot)(sent.json)),
          );
          assert.strictEqual(seen.project.name, project.name);
          const listed = yield* send(`/v1/orgs/${org}/projects`, { cookie: bob }).pipe(
            Effect.flatMap((sent) => as(Catalog.ProjectList)(sent.json)),
          );
          assert.deepStrictEqual(
            Arr.map(listed.projects, (found) => found.id),
            [project.id],
          );
          const units = yield* send(`/v1/projects/${project.id}/units`, { cookie: bob }).pipe(
            Effect.flatMap((sent) => decodeList(sent.json)),
          );
          assert.deepStrictEqual(
            Arr.map(units.units, (unit) => unit.id),
            [first.id],
          );
          yield* answersProblem(send(`/v1/projects/${project.id}/volumes`, { cookie: bob }), 403);
          yield* answersProblem(send(`/v1/projects/${project.id}/variables`, { cookie: bob }), 403);
          yield* answersProblem(send(`/v1/projects/${other.id}`, { cookie: bob }), 404);
        }),
      ),
    );
  });

  describe("GET /v1/units/:unitId/runs", () => {
    it.effect("pages a unit's runs newest first: a crash, then the restart alloco made", () =>
      TestLifecycle.world(({ org }) =>
        Effect.gen(function* () {
          const { send } = yield* harness;
          const cookie = yield* signIn(send);
          const { project, first, second } = yield* seed(send, cookie, org);
          const volume = yield* makeVolume(send, cookie, project.id, "world");
          yield* TestLifecycle.desire(first.id);
          yield* TestLifecycle.mount(first.id, volume.id, "/data");
          const supervisor = yield* UnitReconciler;
          const activity = yield* supervisor.activity;
          const runs = (query = "", who = cookie) =>
            send(`/v1/units/${first.id}/runs${query}`, { cookie: who }).pipe(
              Effect.flatMap((sent) => decodeRuns(sent.json)),
            );
          const none = yield* runs();
          assert.deepStrictEqual([none.runs, none.nextBefore], [[], null]);

          yield* answers(
            send(`/v1/units/${first.id}/actions/start`, { method: "POST", cookie }),
            200,
          );
          const container = yield* TestLifecycle.started(first.id);
          yield* TestLifecycle.exits(container, { exitCode: 1 });
          yield* awaitActivity(activity, "restartScheduled");
          yield* TestClock.adjust(1000);
          yield* awaitActivity(activity, "restarted");
          yield* TestLifecycle.recorded;

          const all = yield* runs();
          assert.deepStrictEqual(
            Arr.map(all.runs, (run) => [run.cause, run.exitCode, run.exitedAt === null]),
            [
              [null, null, true],
              ["crash", 1, false],
            ],
          );
          assert.strictEqual(all.nextBefore, null);
          const { unit } = yield* send(`/v1/units/${first.id}`, { cookie }).pipe(
            Effect.flatMap((sent) => decodeSnapshot(sent.json)),
          );
          assert.strictEqual(all.runs[0]?.id, unit.runtime.runId);

          const newest = yield* runs("?limit=1");
          assert.deepStrictEqual(
            [Arr.map(newest.runs, (run) => run.id), newest.nextBefore],
            [[all.runs[0]?.id], all.runs[0]?.id],
          );
          const older = yield* runs(`?limit=1&before=${newest.nextBefore}`);
          assert.deepStrictEqual(
            [Arr.map(older.runs, (run) => run.id), older.nextBefore],
            [[all.runs[1]?.id], null],
          );

          yield* inviteBob(send, cookie, Access.unitScope(second.id));
          const bob = yield* signIn(send, "bob");
          yield* answersProblem(send(`/v1/units/${first.id}/runs`, { cookie: bob }), 404);
          const own = yield* send(`/v1/units/${second.id}/runs`, { cookie: bob }).pipe(
            Effect.flatMap((sent) => decodeRuns(sent.json)),
          );
          assert.lengthOf(own.runs, 0);
        }),
      ),
    );
  });

  describe("GET /v1/units/:unitId/runs/:runId/logs", () => {
    it.effect("reads a crashed run's own output back, to console readers of its unit only", () =>
      TestLifecycle.world(({ org }) =>
        Effect.gen(function* () {
          const { send } = yield* harness;
          const cookie = yield* signIn(send);
          const { project, first, second } = yield* seed(send, cookie, org);
          const volume = yield* makeVolume(send, cookie, project.id, "world");
          yield* TestLifecycle.desire(first.id);
          yield* TestLifecycle.mount(first.id, volume.id, "/data");
          const supervisor = yield* UnitReconciler;
          const broker = yield* ConsoleBroker;
          const activity = yield* supervisor.activity;
          const printed = Effect.fn("printed")(function* (text: string) {
            const container = yield* TestLifecycle.containerOf(first.id);
            yield* TestLifecycle.print(container, `${text}\n`);
            yield* broker.waitForLine(first.id, text, { timeoutMs: 5000, afterSeq: 0 });
          });
          const logs = (runId: string, query = "", who = cookie, unitId: string = first.id) =>
            send(`/v1/units/${unitId}/runs/${runId}/logs${query}`, { cookie: who });
          const read = (runId: string, query = "") =>
            logs(runId, query).pipe(Effect.flatMap((sent) => decodeLogs(sent.json)));

          yield* answers(
            send(`/v1/units/${first.id}/actions/start`, { method: "POST", cookie }),
            200,
          );
          const container = yield* TestLifecycle.started(first.id);
          yield* TestLifecycle.consoleAttached(first.id);
          yield* printed("booting");
          yield* printed("Exception: boom");
          yield* TestLifecycle.exits(container, { exitCode: 1 });
          yield* awaitActivity(activity, "restartScheduled");
          yield* TestClock.adjust(1000);
          yield* awaitActivity(activity, "restarted");
          yield* TestLifecycle.consoleAttached(first.id);
          yield* printed("second run");
          yield* TestLifecycle.recorded;

          const { runs } = yield* send(`/v1/units/${first.id}/runs`, { cookie }).pipe(
            Effect.flatMap((sent) => decodeRuns(sent.json)),
          );
          const [current, crashed] = runs;
          if (current === undefined || crashed === undefined) return assert.fail("two runs");
          assert.deepStrictEqual([current.hasLogs, crashed.hasLogs], [true, true]);
          // A run's output starts at its first line's seq, after the run before it.
          assert.isTrue((crashed.firstSeq ?? Infinity) < (current.firstSeq ?? -Infinity));

          const crash = yield* read(crashed.id);
          assert.deepStrictEqual(
            Arr.map(crash.lines, (line) => line.text),
            ["booting", "Exception: boom"],
          );
          assert.deepStrictEqual([crash.truncated, crash.available], [false, true]);
          const now = yield* read(current.id);
          assert.deepStrictEqual(
            Arr.map(now.lines, (line) => line.text),
            ["second run"],
          );
          const tail = yield* read(crashed.id, "?limit=1");
          assert.deepStrictEqual(
            [Arr.map(tail.lines, (line) => line.text), tail.truncated],
            [["Exception: boom"], true],
          );

          yield* answersProblem(logs(crashed.id, "", cookie, second.id), 404);

          // A run the console never placed has nothing to read back.
          const commits = yield* CommitCoordinator;
          yield* commits.commit(
            Effect.as(
              SqlClient.SqlClient.use(
                (sql) => sql`UPDATE run SET first_seq = NULL WHERE id = ${crashed.id}`,
              ),
              { result: undefined },
            ),
          );
          const unplaced = yield* read(crashed.id);
          assert.deepStrictEqual([unplaced.lines, unplaced.available], [[], false]);

          const role = yield* send(`/v1/orgs/${org}/roles`, {
            method: "POST",
            cookie,
            json: WATCHER,
          }).pipe(Effect.flatMap((sent) => as(Access.Role)(sent.json)));
          yield* inviteBob(send, cookie, Access.projectScope(project.id), role.id);
          const bob = yield* signIn(send, "bob");
          yield* answers(send(`/v1/units/${first.id}/runs`, { cookie: bob }), 200);
          yield* answersProblem(logs(current.id, "", bob), 403);
        }),
      ),
    );
  });
});
