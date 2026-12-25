/** `alloco unit runs` lists a unit's runs, and `alloco unit logs` prints one, the newest by default. */
import { assert, describe, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";

import { EXIT } from "./CliErrors.ts";
import { alloco, CURSOR, node, parsed } from "./TestApi.ts";

const UNIT = "unt_01m83gn9e8ef7bz15dxksj99sv";
const RUNNING = "run_01m83gn9e8ef7bz15dxksj99s3";
const CRASHED = "run_01m83gn9e8ef7bz15dxksj99s2";
const OLDEST = "run_01m83gn9e8ef7bz15dxksj99s1";

const run = (id: string, firstSeq: number | null, exited: boolean) => ({
  id,
  startedAt: "2026-12-01T10:00:00.000Z",
  exitedAt: exited ? "2026-12-01T10:05:00.000Z" : null,
  exitCode: exited ? 1 : null,
  cause: exited ? "crash" : null,
  hasLogs: firstSeq !== null,
  firstSeq,
});

const LOGS = {
  lines: [
    { seq: 4, at: "2026-12-01T10:04:58.000Z", stream: "stdin", text: "stop" },
    { seq: 5, at: "2026-12-01T10:04:59.000Z", stream: "stdout", text: "Saving the world" },
  ],
  truncated: false,
  available: true,
};

/** A node whose unit ran `runs`, newest first, each with the same output. */
const ran = (runs: ReadonlyArray<ReturnType<typeof run>>) =>
  node(({ method, path }) => {
    if (method !== "GET") return undefined;
    if (path === `/v1/resources/${OLDEST}/parent`) {
      return { status: 200, json: { id: OLDEST, parentId: UNIT } };
    }
    if (path === `/v1/units/${UNIT}/runs`) {
      return { status: 200, json: { cursor: CURSOR, runs, nextBefore: null } };
    }
    return path.startsWith(`/v1/units/${UNIT}/runs/`) ? { status: 200, json: LOGS } : undefined;
  });

const paths = (fake: ReturnType<typeof node>) => Arr.map(fake.sent, ({ path }) => path);

describe("cli/Runs unit logs", () => {
  it.effect("prints the newest run that kept output when no run is named", () =>
    Effect.gen(function* () {
      const fake = ran([run(RUNNING, null, false), run(CRASHED, 4, true), run(OLDEST, 1, true)]);
      const shown = yield* alloco(["unit", "logs", UNIT, "--limit", "50"], fake);
      assert.strictEqual(shown.code, EXIT.ok, Arr.join(shown.err, "\n"));
      assert.deepStrictEqual(shown.out, ["> stop", "Saving the world"]);
      assert.deepStrictEqual(paths(fake), [
        `/v1/units/${UNIT}/runs`,
        `/v1/units/${UNIT}/runs/${CRASHED}/logs?limit=50`,
      ]);
    }),
  );

  it.effect("reads the run it is given", () =>
    Effect.gen(function* () {
      const fake = ran([run(RUNNING, 9, false)]);
      const shown = yield* alloco(["unit", "logs", UNIT, OLDEST], fake);
      assert.strictEqual(shown.code, EXIT.ok);
      assert.deepStrictEqual(paths(fake), [`/v1/units/${UNIT}/runs/${OLDEST}/logs`]);
    }),
  );

  it.effect("lists the runs of the unit it is given", () =>
    Effect.gen(function* () {
      const fake = ran([run(RUNNING, null, false), run(CRASHED, 4, true)]);
      const listed = yield* alloco(["unit", "runs", UNIT], fake);
      assert.strictEqual(listed.code, EXIT.ok, Arr.join(listed.err, "\n"));
      assert.match(listed.out[0] ?? "", /^RUN /u);
      assert.lengthOf(listed.out, 3);
      assert.deepStrictEqual(paths(fake), [`/v1/units/${UNIT}/runs`]);
    }),
  );

  it.effect("says where unit run went", () =>
    Effect.gen(function* () {
      for (const argv of [
        ["unit", "run", "list", "--unit", UNIT],
        ["unit", "run", "logs", OLDEST],
      ]) {
        const old = yield* alloco(argv, ran([]));
        assert.strictEqual(old.code, EXIT.invalid);
        assert.include(
          old.err,
          "error: alloco unit run is gone: alloco unit runs UNIT lists the runs, alloco unit logs UNIT [RUN] prints one",
        );
      }
    }),
  );

  it.effect("says which run it read, and that a unit never ran", () =>
    Effect.gen(function* () {
      const told = yield* alloco(["unit", "logs", UNIT, "--json"], ran([run(RUNNING, 9, false)]));
      const wire = yield* parsed(told.out[0]);
      assert.deepStrictEqual(wire, { runId: RUNNING, ...LOGS });
      const never = yield* alloco(["unit", "logs", UNIT], ran([]));
      assert.strictEqual(never.code, EXIT.ok);
      assert.deepStrictEqual(never.out, ["(this unit has not run yet)"]);
    }),
  );

  it.effect(
    "falls back past a silent newest run to an older run with output, and decodes older nodes without firstSeq",
    () =>
      Effect.gen(function* () {
        const legacyRuns = [
          {
            id: RUNNING,
            startedAt: "2026-12-01T10:06:00.000Z",
            exitedAt: "2026-12-01T10:07:00.000Z",
            exitCode: 1,
            cause: "crash",
            hasLogs: true,
          },
          {
            id: CRASHED,
            startedAt: "2026-12-01T10:00:00.000Z",
            exitedAt: "2026-12-01T10:05:00.000Z",
            exitCode: 1,
            cause: "crash",
            hasLogs: true,
          },
        ];
        const fake = node(({ method, path }) => {
          if (method !== "GET") return undefined;
          if (path === `/v1/units/${UNIT}/runs`) {
            return { status: 200, json: { cursor: CURSOR, runs: legacyRuns, nextBefore: null } };
          }
          if (path === `/v1/units/${UNIT}/runs/${RUNNING}/logs`) {
            return { status: 200, json: { lines: [], truncated: false, available: true } };
          }
          if (path === `/v1/units/${UNIT}/runs/${CRASHED}/logs`) {
            return { status: 200, json: LOGS };
          }
          return undefined;
        });
        const shown = yield* alloco(["unit", "logs", UNIT], fake);
        assert.strictEqual(shown.code, EXIT.ok, Arr.join(shown.err, "\n"));
        assert.deepStrictEqual(shown.out, ["> stop", "Saving the world"]);
      }),
  );

  it.effect("paginates past a silent first page to find an older run with logs", () =>
    Effect.gen(function* () {
      const fake = node(({ method, path }) => {
        if (method !== "GET") return undefined;
        if (path === `/v1/units/${UNIT}/runs`) {
          return {
            status: 200,
            json: { cursor: CURSOR, runs: [run(RUNNING, 9, true)], nextBefore: RUNNING },
          };
        }
        if (path === `/v1/units/${UNIT}/runs?before=${RUNNING}`) {
          return {
            status: 200,
            json: { cursor: CURSOR, runs: [run(CRASHED, 4, true)], nextBefore: null },
          };
        }
        if (path === `/v1/units/${UNIT}/runs/${RUNNING}/logs`) {
          return { status: 200, json: { lines: [], truncated: false, available: true } };
        }
        if (path === `/v1/units/${UNIT}/runs/${CRASHED}/logs`) {
          return { status: 200, json: LOGS };
        }
        return undefined;
      });
      const shown = yield* alloco(["unit", "logs", UNIT], fake);
      assert.strictEqual(shown.code, EXIT.ok, Arr.join(shown.err, "\n"));
      assert.deepStrictEqual(shown.out, ["> stop", "Saving the world"]);
    }),
  );
});
