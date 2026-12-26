/**
 * Nothing a server's owner, its program or a DNS publisher wrote reaches the terminal as an
 * instruction: human-readable lines spell out what would steer it, and program output keeps only
 * its colours.
 */
import { assert, describe, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";

import * as Calls from "./ApiCalls.ts";
import { EXIT } from "./CliErrors.ts";
import * as Render from "./CliRender.ts";
import { type Answer, alloco, CURSOR, node, UNIT, unitJson } from "./TestApi.ts";
import { capturing } from "./TestOutput.ts";

/** Clears the screen, retitles the window, rings the bell and reverses what follows. */
const HOSTILE = "web\u001b[2J\u001b]0;owned\u0007\u009b1A‮\r\nfake";
const SPELLED = "web\\u{1b}[2J\\u{1b}]0;owned\\u{7}\\u{9b}1A\\u{202e}\\u{d}\\u{a}fake";

/** Anything but a tab or a line feed that a terminal would act on instead of showing. */
const STEERS = /[^\P{Cc}\t\n]|[\u202a-\u202e\u2066-\u2069]/u;

const hostileUnit = {
  ...unitJson(5),
  name: HOSTILE,
  wantedState: "running",
  observedState: "stopped",
  runtime: { ...unitJson(5).runtime, cause: HOSTILE },
};

const ALERT = {
  id: "alr_01m83gn9e8ef7bz15dxksj99sv",
  kind: "crash_loop_halted",
  severity: "critical",
  scope: `unit:${UNIT}`,
  subject: `unit:${UNIT}`,
  summary: `${HOSTILE} keeps crashing: alloco stopped restarting it.`,
  detail: { reason: HOSTILE },
  occurrences: 1,
  raisedAt: "2026-12-06T12:00:00.000Z",
  lastRaisedAt: "2026-12-06T12:00:00.000Z",
  acknowledgedAt: null,
  acknowledgedBy: null,
  resolvedAt: null,
};

const ANSWERS: Readonly<Record<string, Answer>> = {
  [`GET /v1/units/${UNIT}`]: { status: 200, json: { cursor: CURSOR, unit: hostileUnit } },
  [`GET /v1/projects/${hostileUnit.projectId}/units`]: {
    status: 200,
    json: { cursor: CURSOR, units: [hostileUnit, { ...hostileUnit, name: "db" }] },
  },
  "GET /v1/alerts": {
    status: 200,
    json: { cursor: CURSOR, alerts: [ALERT], nextBefore: null },
  },
  [`POST /v1/units/${UNIT}/actions/start`]: {
    status: 200,
    json: { unitId: UNIT, action: "start", state: "starting" },
  },
  [`DELETE /v1/units/${UNIT}`]: {
    status: 409,
    json: {
      type: "https://alloco.dev/problems/conflict",
      title: "Request conflicts with the current state",
      status: 409,
      code: "unit_busy",
      detail: `${HOSTILE} is busy.`,
    },
  },
  [`GET /v1/units/${UNIT}/console/output`]: {
    status: 200,
    json: {
      lines: [
        {
          seq: 7,
          at: "2026-12-06T12:00:00.000Z",
          stream: "stdout",
          text: "\u001b[32mDone\u001b[0m\tin 3s\u001b[2J\u001b]0;owned\u0007\u009b1A\r",
        },
      ],
      oldestSeq: 7,
      latestSeq: 7,
      truncated: false,
    },
  },
};

const run = (argv: ReadonlyArray<string>) =>
  alloco(
    argv,
    node(({ method, path }) => ANSWERS[`${method} ${path.replace(/\?.*$/u, "")}`]),
  ).pipe(Effect.provideService(Calls.PollInterval, "1 millis"));

describe("cli/api output", () => {
  it.effect("spells out what would steer a terminal, and keeps a program's colours", () =>
    Effect.gen(function* () {
      const printed = capturing();
      yield* Effect.provideService(
        Effect.all(
          [
            Render.out(HOSTILE),
            Render.err(HOSTILE),
            Render.out(
              Render.program("\u001b[1;31mred\u001b[0m\tand\nmore\u001b[2K\u0007\u009d0;t\u009c"),
            ),
          ],
          { discard: true, concurrency: 1 },
        ),
        Console.Console,
        printed.console,
      );
      assert.deepStrictEqual(printed.out, [SPELLED, "\u001b[1;31mred\u001b[0m\tand\nmore"]);
      assert.deepStrictEqual(printed.err, [SPELLED]);
    }),
  );

  it.effect("lets no style a program left open outlive its line", () =>
    Effect.gen(function* () {
      const printed = capturing();
      yield* Effect.provideService(
        Effect.forEach(
          [
            "\u001b[31mred",
            "\u001b[8mhidden\u001b[1m",
            "\u001b[2Jplain\ttext",
            "\u001b[32mgreen\u001b[0m done",
            "\u001b[32mgreen\u001b[m",
            "\u001b[0;31mred again",
          ],
          (text) => Render.out(Render.program(text)),
          { discard: true, concurrency: 1 },
        ),
        Console.Console,
        printed.console,
      );
      assert.deepStrictEqual(printed.out, [
        "\u001b[31mred\u001b[0m",
        "\u001b[8mhidden\u001b[1m\u001b[0m",
        "plain\ttext",
        "\u001b[32mgreen\u001b[0m done",
        "\u001b[32mgreen\u001b[m",
        "\u001b[0;31mred again\u001b[0m",
      ]);
    }),
  );

  it("measures a table's cells as they are printed", () => {
    assert.deepStrictEqual(
      Render.table(
        ["NAME", "STATE"],
        [
          ["a\u001bb", "running"],
          ["db", "stopped"],
        ],
      ),
      ["NAME      STATE", "a\\u{1b}b  running", "db        stopped"],
    );
  });

  it.live("prints no server's name, cause, alert or refusal as it came", () =>
    Effect.gen(function* () {
      const get = yield* run(["unit", "get", UNIT]);
      const list = yield* run(["unit", "list", "--project", hostileUnit.projectId]);
      const alerts = yield* run(["alert", "list"]);
      const refused = yield* run(["unit", "delete", UNIT]);
      const started = yield* run(["unit", "start", UNIT]);
      const lines = Arr.flatMap([get, list, alerts, refused, started], (ran) => [
        ...ran.out,
        ...ran.err,
      ]);
      assert.isEmpty(Arr.filter(lines, (line) => STEERS.test(line)));
      assert.include(get.out, `name:     ${SPELLED}`);
      assert.include(get.out, `cause:    ${SPELLED}`);
      assert.include(list.out.join("\n"), SPELLED);
      assert.include(alerts.out.join("\n"), SPELLED);
      assert.strictEqual(refused.code, EXIT.conflict);
      assert.include(refused.err, `  detail: ${SPELLED} is busy.`);
      assert.strictEqual(started.code, EXIT.operationFailed);
      const spelled = SPELLED.replace("\\u{a}fake", "");
      const told = started.err.slice(started.err.indexOf(`  detail: ${spelled}`));
      assert.deepStrictEqual(told.slice(0, 2), [`  detail: ${spelled}`, "    fake"], "indented");
    }),
  );

  it.live("shows console output with its colours and nothing else that steers", () =>
    Effect.gen(function* () {
      const ran = yield* run(["unit", "console", "output", UNIT]);
      assert.deepStrictEqual(ran.out, ["7 \u001b[32mDone\u001b[0m\tin 3s", "(latest line 7)"]);
    }),
  );
});
