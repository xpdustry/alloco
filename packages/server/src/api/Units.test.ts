import { Access, Catalog, Runtime } from "@alloco/contract";
import { ConsoleBroker } from "@alloco/runtime/console/ConsoleBroker.ts";
import { assert, describe, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Formatter from "effect/Formatter";
import * as PubSub from "effect/PubSub";
import { TestClock } from "effect/testing";

import * as TestAccess from "#access/TestAccess.ts";
import { OperationRunner } from "#ops/OperationRunner.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import * as TestStore from "#store/TestStore.ts";
import { WriteSql } from "#store/WriteSql.ts";
import type { Activity } from "#units/reconciler/UnitViews.ts";
import * as TestLifecycle from "#units/TestLifecycle.ts";
import { UnitReconciler } from "#units/UnitReconciler.ts";

import {
  answers,
  answersProblem,
  as,
  bodyAs,
  inviteBob,
  makeVolume,
  refused,
  type Send,
  signIn,
  withSeed,
} from "./TestHttp.ts";

const decodeChange = as(Catalog.UnitChange);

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
  permissions: [],
};

const CONSOLE_ONLY = {
  name: "Console",
  permissions: ["console.read", "console.send"],
};

const NEXT_IMAGE = "registry.example/paper@sha256:def";

/** A recipe whose console says when the server is up. */
const DONE_RECIPE = `
slug: paper
name: Paper
runtime:
  image: registry.example/paper@sha256:abc
  user: { uid: 1000, gid: 1000 }
  cmd: [java, -jar, paper.jar]
  workingDir: /data
  console: true
volumes:
  - { name: world, target: /data }
install:
  - name: Download
    shell: { script: "echo installing" }
readiness:
  doneLine: "Done ("
  timeoutMs: 600000
`;

/** Saves a process edit against the server as it is now, and returns it once its operation ends. */
const editProcess = Effect.fn("editProcess")(function* (
  send: Send,
  cookie: string,
  unitId: string,
  process: object,
) {
  const read = send.get(`/v1/units/${unitId}`, cookie).pipe(bodyAs(Catalog.UnitSnapshot));
  const { unit } = yield* read;
  const sent = yield* send.patch(`/v1/units/${unitId}`, cookie, {
    revision: unit.revision,
    process,
  });
  assert.strictEqual(sent.status, 200, Formatter.format(sent.json));
  const { operationId } = yield* decodeChange(sent.json);
  if (operationId !== null) {
    const runner = yield* OperationRunner;
    yield* Effect.orDie(runner.awaitOperation(operationId));
    const ended = yield* send
      .get(`/v1/operations/${operationId}`, cookie)
      .pipe(bodyAs(Runtime.OperationSnapshot));
    assert.deepStrictEqual([ended.operation.state, ended.operation.error], ["done", null]);
  }
  const { unit: after } = yield* read;
  return { process: after.config?.process, operationId };
});

layer(TestStore.platform, { buildPerTest: true })("unit detail", (it) => {
  describe("PATCH /v1/units/:unitId process", () => {
    it.effect(
      "keeps what the edit leaves out, replaces what it names, and resets null",
      withSeed(function* ({ send, cookie, first }) {
        yield* TestLifecycle.desire(first.id);
        yield* TestLifecycle.addImage(NEXT_IMAGE);
        const edit = (process: object) => editProcess(send, cookie, first.id, process);

        const saved = {
          buildId: null,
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
          readiness: { type: "running" },
        };
        const moved = yield* edit({ image: NEXT_IMAGE });
        assert.notStrictEqual(moved.operationId, null);
        assert.deepStrictEqual<unknown>(moved.process, {
          ...saved,
          image: NEXT_IMAGE,
          imageDigest: NEXT_IMAGE,
        });

        const scratch = {
          tmpfs: [{ path: "/run/paper", sizeMiB: 16, mode: "1777" }],
          capAdd: ["CHOWN"],
          shmSizeBytes: 8_388_608,
        };
        const added = yield* edit({
          ...scratch,
          tmpfs: [{ path: "/run/paper", sizeMiB: 16 }],
        });
        const kept = { ...saved, ...scratch };
        assert.deepStrictEqual<unknown>(added.process, {
          ...kept,
          image: NEXT_IMAGE,
          imageDigest: NEXT_IMAGE,
        });

        const replaced = yield* edit({ cmd: ["sh"] });
        assert.deepStrictEqual(replaced.process?.cmd, ["sh"]);
        assert.deepStrictEqual<unknown>(replaced.process?.tmpfs, kept.tmpfs);

        const same = yield* edit({ image: NEXT_IMAGE, cmd: ["sh"] });
        assert.strictEqual(same.operationId, null, "nothing to pin again");
        const none = yield* edit({});
        assert.strictEqual(none.operationId, null);

        const reset = yield* edit({
          cmd: null,
          workingDir: null,
          console: null,
          stopGraceSeconds: null,
          tmpfs: null,
          capAdd: null,
          shmSizeBytes: null,
        });
        assert.deepStrictEqual<unknown>(reset.process, {
          ...kept,
          image: NEXT_IMAGE,
          imageDigest: NEXT_IMAGE,
          cmd: null,
          workingDir: null,
          console: false,
          stopGraceSeconds: null,
          tmpfs: [],
          capAdd: [],
          shmSizeBytes: null,
        });
      }),
    );

    it.effect(
      "shows a recipe server saved before recipes named a readiness the line its runs are checked by",
      withSeed(function* ({ send, cookie, first }) {
        const revision = yield* TestLifecycle.recipeRevision(DONE_RECIPE);
        yield* TestLifecycle.desire(first.id, revision);
        const saved = TestAccess.select`
              SELECT spec_json, hash FROM effective_spec WHERE unit_id = ${first.id}
            `;
        const before = yield* saved;
        const line = { type: "console", doneLine: "Done (", timeoutSeconds: 600 };

        const shown = yield* editProcess(send, cookie, first.id, {});
        assert.deepStrictEqual<unknown>(shown.process?.readiness, line);

        // What it shows, and the `running` it showed before, both name what is saved.
        for (const readiness of [line, { type: "running" }, null]) {
          const same = yield* editProcess(send, cookie, first.id, {
            ...shown.process,
            readiness,
          });
          assert.strictEqual(same.operationId, null);
          assert.deepStrictEqual<unknown>(same.process?.readiness, line);
        }
        const after = yield* saved;
        assert.deepStrictEqual(after, before, "its spec is as it was");

        const { unit } = yield* send
          .get(`/v1/units/${first.id}`, cookie)
          .pipe(bodyAs(Catalog.UnitSnapshot));
        // Any other check is not its recipe's.
        yield* refused(
          send.patch(`/v1/units/${first.id}`, cookie, {
            revision: unit.revision,
            process: { readiness: { type: "tcp", port: 25565 } },
          }),
          422,
        );
      }),
    );

    it.effect(
      "asks a server without a process for its image",
      withSeed(function* ({ send, cookie, first }) {
        const answer = yield* refused(
          send.patch(`/v1/units/${first.id}`, cookie, {
            revision: first.revision,
            process: { cmd: ["sh"] },
          }),
          422,
        );
        assert.include(answer.detail, "registry image");
      }),
    );
  });

  describe("GET /v1/units/:unitId", () => {
    it.effect(
      "reads back the saved process, pinned image, mounts and the last run",
      withSeed(function* ({ send, cookie, project, first }) {
        const bare = yield* send
          .get(`/v1/units/${first.id}`, cookie)
          .pipe(bodyAs(Catalog.UnitSnapshot));
        assert.deepStrictEqual(bare.unit.config, {
          process: null,
          pinnedRecipeRevisionId: null,
          mounts: [],
          pendingRestart: false,
          pendingRestartReasons: [],
          restartNotes: [],
        });
        assert.deepStrictEqual(bare.unit.runtime, {
          cause: null,
          runId: null,
          startedAt: null,
          observedAt: null,
          ready: false,
          readyAt: null,
          readyLate: false,
          readinessProbe: null,
          deployId: null,
        });

        const volume = yield* makeVolume(send, cookie, project.id, "world");
        yield* TestLifecycle.desire(first.id);
        yield* TestLifecycle.mount(first.id, volume.id, "/data");
        const { unit } = yield* send
          .get(`/v1/units/${first.id}`, cookie)
          .pipe(bodyAs(Catalog.UnitSnapshot));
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
          readiness: { type: "running" },
        });
        assert.deepStrictEqual(unit.config?.mounts, [
          { volumeId: volume.id, volumeName: "world", target: "/data", readOnly: false },
        ]);

        const power = (action: string) =>
          send
            .post(`/v1/units/${first.id}/actions/${action}`, cookie)
            .pipe(bodyAs(Runtime.PowerActionResult));
        const admitted = yield* power("start");
        assert.match(admitted.runId ?? "", /^run_/u, "a start names the run it admitted");
        yield* TestLifecycle.started(first.id);
        const ran = yield* send
          .get(`/v1/units/${first.id}`, cookie)
          .pipe(bodyAs(Catalog.UnitSnapshot));
        assert.strictEqual(ran.unit.observedState, "running");
        assert.strictEqual(ran.unit.runtime.runId, admitted.runId);
        assert.isNotNull(ran.unit.runtime.observedAt);
        assert.isNotNull(ran.unit.runtime.startedAt);
        assert.isFalse(ran.unit.config?.pendingRestart);

        const already = yield* power("start");
        assert.strictEqual(already.runId, ran.unit.runtime.runId);

        yield* editProcess(send, cookie, first.id, { console: false });
        const staged = yield* send
          .get(`/v1/units/${first.id}`, cookie)
          .pipe(bodyAs(Catalog.UnitSnapshot));
        assert.isFalse(staged.unit.config?.process?.console);
        assert.isTrue(staged.unit.runtime.console);

        // Readiness and shutdown change the observed state while stdin stays open.
        const commits = yield* CommitCoordinator;
        for (const state of ["starting", "stopping", "running"]) {
          yield* commits.commit(
            Effect.as(
              WriteSql.use(
                (sql) => sql`UPDATE unit SET observed_state = ${state} WHERE id = ${first.id}`,
              ),
              { result: undefined },
            ),
          );
          const snapshot = yield* send
            .get(`/v1/units/${first.id}`, cookie)
            .pipe(bodyAs(Catalog.UnitSnapshot));
          assert.isTrue(snapshot.unit.runtime.console);
        }
        const restarted = yield* power("restart");
        yield* TestLifecycle.started(first.id);
        const again = yield* send
          .get(`/v1/units/${first.id}`, cookie)
          .pipe(bodyAs(Catalog.UnitSnapshot));
        assert.notStrictEqual(again.unit.runtime.runId, ran.unit.runtime.runId);
        assert.strictEqual(restarted.runId, again.unit.runtime.runId);
        assert.isFalse(again.unit.runtime.console);
        const stopped = yield* power("stop");
        assert.notProperty(stopped, "runId");
        assert.isNotNull(again.unit.runtime.startedAt);
      }),
    );

    it.effect(
      "keeps the configuration from whoever cannot read it, in a list too",
      withSeed(function* ({ send, cookie, project, first }, { org }) {
        yield* TestLifecycle.desire(first.id);
        const role = yield* send
          .post(`/v1/orgs/${org}/roles`, cookie, WATCHER)
          .pipe(bodyAs(Access.Role));
        yield* inviteBob(send, cookie, Access.projectScope(project.id), role.id);
        const bob = yield* signIn(send, "bob");

        const seen = yield* send
          .get(`/v1/units/${first.id}`, bob)
          .pipe(bodyAs(Catalog.UnitSnapshot));
        assert.strictEqual(seen.unit.id, first.id);
        assert.isNull(seen.unit.config);
        const listed = yield* send
          .get(`/v1/projects/${project.id}/units`, bob)
          .pipe(bodyAs(Catalog.UnitList));
        assert.lengthOf(listed.units, 2);
        assert.isTrue(Arr.every(listed.units, (unit) => unit.config === null));

        const mine = yield* send
          .get(`/v1/projects/${project.id}/units`, cookie)
          .pipe(bodyAs(Catalog.UnitList));
        assert.isTrue(Arr.every(mine.units, (unit) => unit.config !== null));
      }),
    );
  });

  describe("GET /v1/projects/:projectId for whoever reaches it", () => {
    it.effect(
      "shows a console-only member the project and their server, nothing more",
      withSeed(function* ({ send, cookie, project, first }, { org }) {
        yield* TestLifecycle.desire(first.id);
        yield* send.post(`/v1/units/${first.id}/actions/start`, cookie);
        yield* TestLifecycle.started(first.id);
        const other = yield* send
          .post(`/v1/orgs/${org}/projects`, cookie, { name: "elsewhere" })
          .pipe(bodyAs(Catalog.Project));
        const role = yield* send
          .post(`/v1/orgs/${org}/roles`, cookie, CONSOLE_ONLY)
          .pipe(bodyAs(Access.Role));
        yield* inviteBob(send, cookie, Access.unitScope(first.id), role.id);
        const bob = yield* signIn(send, "bob");

        const seen = yield* send
          .get(`/v1/projects/${project.id}`, bob)
          .pipe(bodyAs(Catalog.ProjectSnapshot));
        assert.strictEqual(seen.project.name, project.name);
        const listed = yield* send
          .get(`/v1/orgs/${org}/projects`, bob)
          .pipe(bodyAs(Catalog.ProjectList));
        assert.deepStrictEqual(
          Arr.map(listed.projects, (found) => found.id),
          [project.id],
        );
        const units = yield* send
          .get(`/v1/projects/${project.id}/units`, bob)
          .pipe(bodyAs(Catalog.UnitList));
        assert.isNull(units.units[0]?.config);
        assert.isTrue(units.units[0]?.runtime.console);
        assert.deepStrictEqual(
          Arr.map(units.units, (unit) => unit.id),
          [first.id],
        );
        const fleet = (who: string) =>
          send.get(`/v1/orgs/${org}/fleet`, who).pipe(bodyAs(Catalog.Fleet));
        const limited = yield* fleet(bob);
        assert.isFalse(limited.canCreateProject);
        assert.lengthOf(limited.projects, 1);
        const [visible] = limited.projects;
        assert.strictEqual(visible?.project.id, project.id);
        assert.isFalse(visible?.canCreate);
        assert.isFalse(visible?.canCustomize);
        assert.deepStrictEqual(
          visible?.units.map(({ id }) => id),
          [first.id],
        );
        assert.strictEqual(visible?.units[0]?.runtime.runId, units.units[0]?.runtime.runId);
        assert.strictEqual(visible?.units[0]?.observedState, "running");
        const admin = yield* fleet(cookie);
        assert.isTrue(admin.canCreateProject);
        assert.lengthOf(admin.projects, 2);
        assert.isTrue(
          admin.projects.every(({ canCreate, canCustomize }) => canCreate && canCustomize),
        );
        assert.deepStrictEqual(
          admin.projects.find(({ project }) => project.id === other.id)?.units,
          [],
        );
        const volumes = yield* send
          .get(`/v1/projects/${project.id}/volumes`, bob)
          .pipe(bodyAs(Runtime.VolumeList));
        assert.deepStrictEqual(
          volumes.volumes,
          [],
          "none through a server whose settings are hidden",
        );
        yield* answersProblem(send.get(`/v1/projects/${project.id}/variables`, bob), 403);
        yield* answersProblem(send.get(`/v1/projects/${other.id}`, bob), 404);
      }),
    );
  });

  describe("GET /v1/units/:unitId/runs", () => {
    it.effect(
      "pages a unit's runs newest first: a crash, then the restart alloco made",
      withSeed(function* ({ send, cookie, project, first, second }) {
        const volume = yield* makeVolume(send, cookie, project.id, "world");
        yield* TestLifecycle.desire(first.id);
        yield* TestLifecycle.mount(first.id, volume.id, "/data");
        const supervisor = yield* UnitReconciler;
        const activity = yield* supervisor.activity;
        const runs = (query = "", who = cookie) =>
          send.get(`/v1/units/${first.id}/runs${query}`, who).pipe(bodyAs(Runtime.UnitRunList));
        const none = yield* runs();
        assert.deepStrictEqual([none.runs, none.nextBefore], [[], null]);

        yield* answers(send.post(`/v1/units/${first.id}/actions/start`, cookie), 200);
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
        const { unit } = yield* send
          .get(`/v1/units/${first.id}`, cookie)
          .pipe(bodyAs(Catalog.UnitSnapshot));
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
        yield* answersProblem(send.get(`/v1/units/${first.id}/runs`, bob), 404);
        const own = yield* send
          .get(`/v1/units/${second.id}/runs`, bob)
          .pipe(bodyAs(Runtime.UnitRunList));
        assert.lengthOf(own.runs, 0);
      }),
    );
  });

  describe("GET /v1/units/:unitId/runs/:runId/logs", () => {
    it.effect(
      "reads a crashed run's own output back, to console readers of its unit only",
      withSeed(function* ({ send, cookie, project, first, second }, { org }) {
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
          send.get(`/v1/units/${unitId}/runs/${runId}/logs${query}`, who);
        const read = (runId: string, query = "") =>
          logs(runId, query).pipe(bodyAs(Runtime.RunLogs));

        yield* answers(send.post(`/v1/units/${first.id}/actions/start`, cookie), 200);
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

        const { runs } = yield* send
          .get(`/v1/units/${first.id}/runs`, cookie)
          .pipe(bodyAs(Runtime.UnitRunList));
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
            WriteSql.use((sql) => sql`UPDATE run SET first_seq = NULL WHERE id = ${crashed.id}`),
            { result: undefined },
          ),
        );
        const unplaced = yield* read(crashed.id);
        assert.deepStrictEqual([unplaced.lines, unplaced.available], [[], false]);

        const role = yield* send
          .post(`/v1/orgs/${org}/roles`, cookie, WATCHER)
          .pipe(bodyAs(Access.Role));
        yield* inviteBob(send, cookie, Access.projectScope(project.id), role.id);
        const bob = yield* signIn(send, "bob");
        yield* answers(send.get(`/v1/units/${first.id}/runs`, bob), 200);
        yield* answersProblem(logs(current.id, "", bob), 403);
      }),
    );
  });
});
