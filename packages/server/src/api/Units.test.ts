import { Access, Catalog, Gateway, Runtime } from "@alloco/contract";
import { ConsoleBroker } from "@alloco/runtime/console/ConsoleBroker.ts";
import { assert, describe, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Formatter from "effect/Formatter";

import { OperationRunner } from "#ops/OperationRunner.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import * as TestStore from "#store/TestStore.ts";
import { WriteSql } from "#store/WriteSql.ts";
import * as TestLifecycle from "#units/TestLifecycle.ts";

import {
  answers,
  answersProblem,
  as,
  bodyAs,
  inviteBob,
  makeVolume,
  type Send,
  signIn,
  withSeed,
} from "./TestHttp.ts";

const decodeChange = as(Catalog.UnitChange);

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

/** Saves a process edit against the server as it is now, and returns it once its operation ends. */
const editProcess = Effect.fn("editProcess")(function* (
  send: Send,
  cookie: string,
  unitId: string,
  process: object,
) {
  const read = send.get(`/api/units/${unitId}`, cookie).pipe(bodyAs(Catalog.UnitSnapshot));
  const { unit } = yield* read;
  const sent = yield* send.patch(`/api/units/${unitId}`, cookie, {
    revision: unit.revision,
    process,
  });
  assert.strictEqual(sent.status, 200, Formatter.format(sent.json));
  const { operationId } = yield* decodeChange(sent.json);
  if (operationId !== null) {
    const runner = yield* OperationRunner;
    yield* Effect.orDie(runner.awaitOperation(operationId));
    const ended = yield* send
      .get(`/api/operations/${operationId}`, cookie)
      .pipe(bodyAs(Runtime.OperationSnapshot));
    assert.deepStrictEqual([ended.operation.state, ended.operation.error], ["done", null]);
  }
  const { unit: after } = yield* read;
  return { process: after.config?.process, operationId };
});

layer(TestStore.platform, { buildPerTest: true })("unit detail", (it) => {
  describe("PATCH /api/units/:unitId process", () => {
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
  });

  describe("GET /api/units/:unitId", () => {
    it.effect(
      "keeps the configuration from whoever cannot read it, in a list too",
      withSeed(function* ({ send, cookie, project, first }, { org }) {
        yield* TestLifecycle.desire(first.id);
        const role = yield* send
          .post(`/api/orgs/${org}/roles`, cookie, WATCHER)
          .pipe(bodyAs(Access.Role));
        yield* inviteBob(send, cookie, Access.projectScope(project.id), role.id);
        const bob = yield* signIn(send, "bob");

        const seen = yield* send
          .get(`/api/units/${first.id}`, bob)
          .pipe(bodyAs(Catalog.UnitSnapshot));
        assert.strictEqual(seen.unit.id, first.id);
        assert.isNull(seen.unit.config);
        const listed = yield* send
          .get(`/api/projects/${project.id}/units`, bob)
          .pipe(bodyAs(Catalog.UnitList));
        assert.lengthOf(listed.units, 2);
        assert.isTrue(Arr.every(listed.units, (unit) => unit.config === null));

        const mine = yield* send
          .get(`/api/projects/${project.id}/units`, cookie)
          .pipe(bodyAs(Catalog.UnitList));
        assert.isTrue(Arr.every(mine.units, (unit) => unit.config !== null));
      }),
    );
  });

  describe("GET /api/projects/:projectId for whoever reaches it", () => {
    it.effect(
      "shows a console-only member the project and their server, nothing more",
      withSeed(function* ({ send, cookie, project, first }, { org }) {
        yield* TestLifecycle.desire(first.id);
        yield* send.post(`/api/units/${first.id}/actions/start`, cookie);
        yield* TestLifecycle.started(first.id);
        const other = yield* send
          .post(`/api/orgs/${org}/projects`, cookie, { name: "elsewhere" })
          .pipe(bodyAs(Catalog.Project));
        const role = yield* send
          .post(`/api/orgs/${org}/roles`, cookie, CONSOLE_ONLY)
          .pipe(bodyAs(Access.Role));
        yield* inviteBob(send, cookie, Access.unitScope(first.id), role.id);
        const bob = yield* signIn(send, "bob");

        const seen = yield* send
          .get(`/api/projects/${project.id}`, bob)
          .pipe(bodyAs(Catalog.ProjectSnapshot));
        assert.strictEqual(seen.project.name, project.name);
        const listed = yield* send
          .get(`/api/orgs/${org}/projects`, bob)
          .pipe(bodyAs(Catalog.ProjectList));
        assert.deepStrictEqual(
          Arr.map(listed.projects, (found) => found.id),
          [project.id],
        );
        const units = yield* send
          .get(`/api/projects/${project.id}/units`, bob)
          .pipe(bodyAs(Catalog.UnitList));
        assert.isNull(units.units[0]?.config);
        assert.isTrue(units.units[0]?.runtime.console);
        assert.deepStrictEqual(
          Arr.map(units.units, (unit) => unit.id),
          [first.id],
        );
        const fleet = (who: string) =>
          send.get(`/api/orgs/${org}/fleet`, who).pipe(bodyAs(Catalog.Fleet));
        const limited = yield* fleet(bob);
        assert.isFalse(limited.canCreateProject);
        assert.lengthOf(limited.projects, 1);
        const [visible] = limited.projects;
        assert.strictEqual(visible?.project.id, project.id);
        assert.isFalse(visible?.canCreate);
        assert.isFalse(visible?.canCustomize);
        assert.isFalse(visible?.canDelete);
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
          admin.projects.every((seen) => seen.canCreate && seen.canCustomize && seen.canDelete),
        );
        assert.deepStrictEqual(
          admin.projects.find(({ project }) => project.id === other.id)?.units,
          [],
        );
        const volumes = yield* send
          .get(`/api/projects/${project.id}/volumes`, bob)
          .pipe(bodyAs(Runtime.VolumeList));
        assert.deepStrictEqual(
          volumes.volumes,
          [],
          "none through a server whose settings are hidden",
        );
        yield* answersProblem(send.get(`/api/projects/${project.id}/variables`, bob), 403);
        yield* answersProblem(send.get(`/api/projects/${other.id}`, bob), 404);
      }),
    );
  });

  describe("GET /api/projects/:projectId/ports and /domains", () => {
    it.effect(
      "lists the network of every server the caller may read it of, and no other",
      withSeed(function* ({ send, cookie, project, first, second }, { org }) {
        const elsewhere = yield* send
          .post(`/api/orgs/${org}/projects`, cookie, { name: "elsewhere" })
          .pipe(bodyAs(Catalog.Project));
        for (const [index, unit] of [first, second].entries()) {
          const port = yield* send
            .post(`/api/units/${unit.id}/ports`, cookie, {
              containerPort: 9090,
              protocol: "tcp",
              http: true,
            })
            .pipe(bodyAs(Catalog.UnitPort));
          const claimed = yield* send.post(`/api/units/${unit.id}/domains`, cookie, {
            portId: port.id,
            hostname: `map${index}.example.com`,
          });
          assert.strictEqual(claimed.status, 201, Formatter.format(claimed.json));
        }
        const role = yield* send
          .post(`/api/orgs/${org}/roles`, cookie, WATCHER)
          .pipe(bodyAs(Access.Role));
        yield* inviteBob(send, cookie, Access.unitScope(first.id), role.id);
        const bob = yield* signIn(send, "bob");

        const portsOf = (path: string, who: string) =>
          send.get(`/api/${path}/ports`, who).pipe(
            bodyAs(Catalog.PortList),
            Effect.map(({ ports }) => ports),
          );
        const domainsOf = (path: string, who: string) =>
          send.get(`/api/${path}/domains`, who).pipe(
            bodyAs(Gateway.ProjectDomainList),
            Effect.map(({ domains }) => domains),
          );
        const within = `projects/${project.id}`;
        const byId = (rows: ReadonlyArray<{ readonly id: string }>) =>
          rows.toSorted((a, b) => a.id.localeCompare(b.id));
        for (const read of [portsOf, domainsOf]) {
          const own = yield* read(`units/${first.id}`, cookie);
          const other = yield* read(`units/${second.id}`, cookie);
          assert.isNotEmpty(own);
          assert.isNotEmpty(other);
          assert.deepStrictEqual<unknown>(
            byId(yield* read(within, cookie)),
            byId([...own, ...other]),
          );
          assert.deepStrictEqual<unknown>(yield* read(within, bob), own);
          assert.deepStrictEqual<unknown>(yield* read(`projects/${elsewhere.id}`, cookie), []);
        }
        yield* answersProblem(send.get(`/api/projects/${elsewhere.id}/ports`, bob), 404);
        yield* answersProblem(send.get(`/api/projects/${elsewhere.id}/domains`, bob), 404);
      }),
    );
  });

  describe("GET /api/units/:unitId/runs/:runId/logs", () => {
    it.effect(
      "reads a crashed run's own output back, to console readers of its unit only",
      withSeed(function* ({ send, cookie, project, first, second }, { org }) {
        const volume = yield* makeVolume(send, cookie, project.id, "world");
        yield* TestLifecycle.desire(first.id);
        yield* TestLifecycle.mount(first.id, volume.id, "/data");
        const broker = yield* ConsoleBroker;
        const printed = Effect.fn("printed")(function* (text: string) {
          const container = yield* TestLifecycle.containerOf(first.id);
          yield* TestLifecycle.print(container, `${text}\n`);
          yield* broker.waitForLine(first.id, text, { timeoutMs: 5000, afterSeq: 0 });
        });
        const logs = (runId: string, query = "", who = cookie, unitId: string = first.id) =>
          send.get(`/api/units/${unitId}/runs/${runId}/logs${query}`, who);
        const read = (runId: string, query = "") =>
          logs(runId, query).pipe(bodyAs(Runtime.RunLogs));

        yield* answers(send.post(`/api/units/${first.id}/actions/start`, cookie), 200);
        const container = yield* TestLifecycle.started(first.id);
        yield* TestLifecycle.consoleAttached(first.id);
        yield* printed("booting");
        yield* printed("Exception: boom");
        yield* TestLifecycle.exits(container, { exitCode: 1 });
        yield* TestLifecycle.restartsAfter(first.id, 1000);
        yield* TestLifecycle.consoleAttached(first.id);
        yield* printed("second run");
        yield* TestLifecycle.recorded;

        const { runs } = yield* send
          .get(`/api/units/${first.id}/runs`, cookie)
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
          .post(`/api/orgs/${org}/roles`, cookie, WATCHER)
          .pipe(bodyAs(Access.Role));
        yield* inviteBob(send, cookie, Access.projectScope(project.id), role.id);
        const bob = yield* signIn(send, "bob");
        yield* answers(send.get(`/api/units/${first.id}/runs`, bob), 200);
        yield* answersProblem(logs(current.id, "", bob), 403);
      }),
    );
  });
});
