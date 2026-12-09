/**
 * `--ready` and `--ready-timeout` on `unit create` and `unit edit`, and how a unit says whether
 * its run is ready.
 */
import { assert, describe, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as TestClock from "effect/testing/TestClock";

import { EXIT } from "./Exit.ts";
import * as Readiness from "./Readiness.ts";
import { alloco, CURSOR, node, UNIT, unitJson } from "./TestNode.ts";

const NOW = "2026-12-09T12:00:00.000Z";
const PROJECT = "prj_01m83gn9e8ef7bz15dxksj99sv";
const PATH = `/v1/units/${UNIT}`;

const ago = (seconds: number) =>
  DateTime.formatIso(DateTime.subtract(DateTime.makeUnsafe(NOW), { seconds }));

const processOf = (readiness: unknown) => ({
  image: "nginx:1.29",
  buildId: null,
  imageDigest: `sha256:${"a".repeat(64)}`,
  user: null,
  runsAs: { uid: 10_000, gid: 10_000 },
  entrypoint: null,
  cmd: null,
  workingDir: null,
  console: false,
  stopGraceSeconds: null,
  tmpfs: [],
  capAdd: [],
  shmSizeBytes: null,
  readiness,
});

const unitWith = (
  readiness: unknown,
  state: { readonly observedState: string; readonly runtime?: Readonly<Record<string, unknown>> },
) => {
  const base = unitJson(4);
  return {
    ...base,
    observedState: state.observedState,
    wantedState: "running",
    runtime: { ...base.runtime, ...state.runtime },
    config: {
      process: processOf(readiness),
      pinnedRecipeRevisionId: null,
      mounts: [],
      pendingRestart: false,
      pendingRestartReasons: [],
      restartNotes: [],
    },
  };
};

const calls = (fake: ReturnType<typeof node>) =>
  Arr.map(fake.sent, ({ method, path, body }) => ({ method, path, body }));

/** A node holding `unit`: it answers reads with it and writes with the unit one revision on. */
const holding = (unit: unknown) =>
  node(({ method }) =>
    method === "GET"
      ? { status: 200, json: { cursor: CURSOR, unit } }
      : { status: 200, json: { unit: unitJson(5), operationId: null } },
  );

const parseFails = (given: string) =>
  Effect.map(Effect.exit(Readiness.parse(given)), (exit) => Exit.isFailure(exit));

describe("cli/api --ready", () => {
  it.effect("spells each check the contract has", () =>
    Effect.gen(function* () {
      const specs = [
        ["running", { type: "running" }],
        ["docker", { type: "docker" }],
        ["tcp:25565", { type: "tcp", port: 25_565 }],
        ["http:8080", { type: "http", port: 8080, path: "/" }],
        ["http:8080/health", { type: "http", port: 8080, path: "/health" }],
        [
          "http:8080/health?deep=1=204",
          { type: "http", port: 8080, path: "/health?deep=1", expectedStatus: 204 },
        ],
        ["http:80=301", { type: "http", port: 80, path: "/", expectedStatus: 301 }],
        ["console:Done (1.2s)!", { type: "console", doneLine: "Done (1.2s)!" }],
      ] as const;
      for (const [given, expected] of specs) {
        const parsed = yield* Readiness.parse(given);
        assert.deepStrictEqual(parsed, expected, given);
      }
    }),
  );

  it.effect("refuses what is no check, with the spelling it wants", () =>
    Effect.gen(function* () {
      for (const given of [
        "",
        "ready",
        "tcp",
        "tcp:",
        "tcp:web",
        "tcp:0",
        "tcp:65536",
        "http:80/with space",
        "http:80/ok=099",
        "http:80/ok=600",
        "http:health",
        "docker:8080",
        "console:",
      ]) {
        const failed = yield* parseFails(given);
        assert.isTrue(failed, given);
      }
      const error = yield* Effect.flip(Readiness.parse("tcp:web"));
      assert.include(error.message, 'invalid --ready "tcp:web"');
      assert.include(error.message, "tcp:PORT");
    }),
  );

  it.effect("writes a check back the way it was spelled, with its pacing", () =>
    Effect.sync(() => {
      assert.strictEqual(Readiness.describe({ type: "running" }), "running");
      assert.strictEqual(
        Readiness.describe({ type: "http", port: 8080, path: "/health", expectedStatus: 204 }),
        "http:8080/health=204",
      );
      assert.strictEqual(
        Readiness.describe({ type: "tcp", port: 80, intervalSeconds: 5, timeoutSeconds: 90 }),
        "tcp:80 (every 5s, gives up after 1m30s)",
      );
    }),
  );
});

describe("cli/api unit create --ready", () => {
  const create = (argv: ReadonlyArray<string>, file: string) => {
    const fake = node(() => ({
      status: 201,
      json: { unit: unitJson(1), operationId: null },
    }));
    return Effect.map(
      alloco(["unit", "create", "--project", PROJECT, "-", ...argv], fake, { stdin: file }),
      (ran) => ({ ...ran, calls: calls(fake) }),
    );
  };
  const FILE = `{ "name": "web", "kind": "app", "process": { "image": "nginx:1.29" } }`;
  const body = (process: unknown) => ({
    method: "POST",
    path: `/v1/projects/${PROJECT}/units`,
    body: { name: "web", kind: "app", process },
  });

  it.effect("puts the check in the process, and the timeout on it", () =>
    Effect.gen(function* () {
      const plain = yield* create(["--ready", "http:8080/health=204"], FILE);
      assert.strictEqual(plain.code, EXIT.ok);
      assert.deepStrictEqual(plain.calls, [
        body({
          image: "nginx:1.29",
          readiness: { type: "http", port: 8080, path: "/health", expectedStatus: 204 },
        }),
      ]);
      const timed = yield* create(["--ready", "tcp:8080", "--ready-timeout", "10m"], FILE);
      assert.deepStrictEqual(timed.calls, [
        body({
          image: "nginx:1.29",
          readiness: { type: "tcp", port: 8080, timeoutSeconds: 600 },
        }),
      ]);
    }),
  );

  it.effect("lays flags over the file's readiness, and sends a file's own untouched", () =>
    Effect.gen(function* () {
      const file = `{ "name": "web", "kind": "app", "process": { "image": "nginx:1.29",
        "readiness": { "type": "tcp", "port": 80, "intervalSeconds": 5 } } }`;
      const timeout = yield* create(["--ready-timeout", "90s"], file);
      assert.deepStrictEqual(timeout.calls, [
        body({
          image: "nginx:1.29",
          readiness: { type: "tcp", port: 80, intervalSeconds: 5, timeoutSeconds: 90 },
        }),
      ]);
      const replaced = yield* create(["--ready", "docker"], file);
      assert.deepStrictEqual(replaced.calls, [
        body({ image: "nginx:1.29", readiness: { type: "docker" } }),
      ]);
      const untouched = yield* create([], file);
      assert.deepStrictEqual(untouched.calls, [
        body({
          image: "nginx:1.29",
          readiness: { type: "tcp", port: 80, intervalSeconds: 5 },
        }),
      ]);
    }),
  );

  it.effect("refuses a bad check, a timeout out of bounds, and one with nothing to time", () =>
    Effect.gen(function* () {
      for (const argv of [
        ["--ready", "tcp:99999"],
        ["--ready", "nope"],
        ["--ready", "tcp:80", "--ready-timeout", "2s"],
        ["--ready", "tcp:80", "--ready-timeout", "2h"],
        ["--ready", "tcp:80", "--ready-timeout", "soon"],
        ["--ready", "running", "--ready-timeout", "30s"],
        ["--ready-timeout", "30s"],
      ]) {
        const ran = yield* create(argv, FILE);
        assert.strictEqual(ran.code, EXIT.invalid, argv.join(" "));
        assert.isEmpty(ran.calls, argv.join(" "));
      }
    }),
  );
});

describe("cli/api unit edit --ready", () => {
  const edit = (unit: unknown, argv: ReadonlyArray<string>, stdin?: string) => {
    const fake = holding(unit);
    return Effect.map(
      alloco(["unit", "edit", UNIT, ...argv], fake, stdin === undefined ? {} : { stdin }),
      (ran) => ({ ...ran, calls: calls(fake) }),
    );
  };
  const READ = { method: "GET", path: PATH, body: undefined };
  const patch = (body: unknown) => ({ method: "PATCH", path: PATH, body });
  const saved = unitWith(
    { type: "http", port: 8080, path: "/health" },
    { observedState: "stopped" },
  );

  it.effect("replaces the check from the flag, at the revision it reads", () =>
    Effect.gen(function* () {
      const ran = yield* edit(saved, ["--ready", "tcp:25565"]);
      assert.strictEqual(ran.code, EXIT.ok);
      assert.deepStrictEqual(ran.calls, [
        READ,
        patch({ revision: 4, process: { readiness: { type: "tcp", port: 25_565 } } }),
      ]);
    }),
  );

  it.effect("changes only the timeout of the check the server has", () =>
    Effect.gen(function* () {
      const ran = yield* edit(saved, ["--ready-timeout", "5m"]);
      assert.deepStrictEqual(ran.calls, [
        READ,
        patch({
          revision: 4,
          process: {
            readiness: { type: "http", port: 8080, path: "/health", timeoutSeconds: 300 },
          },
        }),
      ]);
      const none = yield* edit(unitWith({ type: "running" }, { observedState: "stopped" }), [
        "--ready-timeout",
        "5m",
      ]);
      assert.strictEqual(none.code, EXIT.invalid);
      assert.deepStrictEqual(none.calls, [READ]);
    }),
  );

  it.effect("keeps the other process fields, and takes a file's null as the reset", () =>
    Effect.gen(function* () {
      const both = yield* edit(
        saved,
        ["-", "--ready", "docker", "--revision", "3"],
        `{ "process": { "cmd": ["serve"] } }`,
      );
      assert.deepStrictEqual(both.calls, [
        patch({ revision: 3, process: { cmd: ["serve"], readiness: { type: "docker" } } }),
      ]);
      const reset = yield* edit(
        saved,
        ["-", "--revision", "3"],
        `{ "process": { "readiness": null } }`,
      );
      assert.deepStrictEqual(reset.calls, [patch({ revision: 3, process: { readiness: null } })]);
    }),
  );

  it.effect("refuses an edit that names nothing, as before", () =>
    Effect.gen(function* () {
      const ran = yield* edit(saved, []);
      assert.strictEqual(ran.code, EXIT.invalid);
      assert.include(ran.err.join("\n"), "--ready");
    }),
  );
});

describe("cli/api unit readiness output", () => {
  const show = Effect.fn("Readiness.show")(function* (unit: unknown, argv: ReadonlyArray<string>) {
    yield* TestClock.setTime(DateTime.toEpochMillis(DateTime.makeUnsafe(NOW)));
    const fake = node(({ path }) => ({
      status: 200,
      json: path.includes("/units/") ? { cursor: CURSOR, unit } : { cursor: CURSOR, units: [unit] },
    }));
    return (yield* alloco(argv, fake)).out;
  });
  /** What a field of `unit get` says, whatever width its keys are padded to. */
  const line = (out: ReadonlyArray<string>, key: string) =>
    out.find((one) => one.startsWith(`${key}:`))?.replace(/^[a-z]+: +/u, "");

  it.effect(
    "tells a running unit that is not ready what its last probe said, and how long ago",
    () =>
      Effect.gen(function* () {
        const unit = unitWith(
          { type: "http", port: 8080, path: "/health", expectedStatus: 204, timeoutSeconds: 600 },
          {
            observedState: "running",
            runtime: {
              readinessProbe: { at: ago(12), ok: false, detail: "GET /health answered 503" },
            },
          },
        );
        const out = yield* show(unit, ["unit", "get", UNIT]);
        assert.strictEqual(
          line(out, "ready"),
          "no (http:8080/health=204 (gives up after 10m); last probe failed 12s ago: GET /health answered 503)",
        );
        const listed = yield* show(unit, ["unit", "list", "--project", PROJECT]);
        assert.deepStrictEqual(listed[1]?.split(/ {2,}/u).slice(0, 5), [
          UNIT,
          "web",
          "app",
          "running (wants running)",
          "no",
        ]);
      }),
  );

  it.effect("says since when a ready unit is, and shows nothing for one with no run", () =>
    Effect.gen(function* () {
      const ready = unitWith(
        { type: "running" },
        { observedState: "running", runtime: { ready: true, readyAt: ago(60) } },
      );
      const out = yield* show(ready, ["unit", "get", UNIT]);
      assert.strictEqual(line(out, "ready"), `yes, since ${ago(60)}`);
      const checked = unitWith(
        { type: "tcp", port: 80 },
        { observedState: "running", runtime: { ready: true, readyAt: ago(60) } },
      );
      const checkedOut = yield* show(checked, ["unit", "get", UNIT]);
      assert.strictEqual(line(checkedOut, "ready"), `yes, since ${ago(60)} (tcp:80)`);
      const stopped = yield* show(unitWith({ type: "running" }, { observedState: "stopped" }), [
        "unit",
        "get",
        UNIT,
      ]);
      assert.strictEqual(line(stopped, "ready"), "-");
      const stoppedChecked = yield* show(
        unitWith({ type: "docker" }, { observedState: "stopped" }),
        ["unit", "get", UNIT],
      );
      assert.strictEqual(line(stoppedChecked, "ready"), "- (docker)");
    }),
  );

  it.effect("names the cause of a unit that waits for its turn or its dependencies", () =>
    Effect.gen(function* () {
      const waiting = unitWith(
        { type: "tcp", port: 80 },
        {
          observedState: "waiting",
          runtime: { cause: "Waiting for its turn to start." },
        },
      );
      const out = yield* show(waiting, ["unit", "get", UNIT]);
      assert.strictEqual(line(out, "cause"), "Waiting for its turn to start.");
      assert.strictEqual(line(out, "ready"), "- (tcp:80)");
      const listed = yield* show(waiting, ["unit", "list", "--project", PROJECT]);
      assert.include(listed[1], "waiting (wants running): Waiting for its turn to start.");
    }),
  );
});
