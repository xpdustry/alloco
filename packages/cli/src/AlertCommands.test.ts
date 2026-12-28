/**
 * `alert list` reads open alerts unless told otherwise, most severe and most recent first, and
 * `acknowledge` and `resolve` act on one alert by ID.
 */
import { assert, describe, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import { EXIT } from "./CliErrors.ts";
import { alloco, CURSOR, node, OPERATION, parsed, UNIT } from "./TestApi.ts";

const NOW = "2026-12-09T12:00:00.000Z";
const ALERT = "alr_01m83gn9e8ef7bz15dxksj99sv";
const OLDER = "alr_01m83gn9e8ef7bz15dxksj99sw";
const NEWER = "alr_01m83gn9e8ef7bz15dxksj99sx";
const PROJECT = "prj_01m83gn9e8ef7bz15dxksj99sv";
const VOLUME = "vol_01m83gn9e8ef7bz15dxksj99sv";
const PERSON = "per_01m83gn9e8ef7bz15dxksj99sv";

const ago = (seconds: number) =>
  DateTime.formatIso(DateTime.subtract(DateTime.makeUnsafe(NOW), { seconds }));

const alert = (overrides: Readonly<Record<string, unknown>> = {}) => ({
  id: ALERT,
  kind: "dependency_ready_timeout",
  severity: "warning",
  scope: `unit:${UNIT}`,
  subject: `unit:${UNIT}`,
  summary: "web started without waiting for db: it was not ready after 300 s",
  detail: { dependency: "db", waitedSeconds: 300 },
  occurrences: 1,
  raisedAt: ago(600),
  lastRaisedAt: ago(600),
  acknowledgedAt: null,
  acknowledgedBy: null,
  resolvedAt: null,
  ...overrides,
});

const listing = (alerts: ReadonlyArray<unknown>, nextBefore: string | null = null) => ({
  cursor: CURSOR,
  alerts,
  nextBefore,
});

const run = (argv: ReadonlyArray<string>, answer: { status: number; json: unknown }) => {
  const fake = node(() => answer);
  return Effect.gen(function* () {
    yield* TestClock.setTime(DateTime.toEpochMillis(DateTime.makeUnsafe(NOW)));
    const ran = yield* alloco(["alert", ...argv], fake);
    return {
      ...ran,
      sent: Arr.map(fake.sent, ({ method, path }) => `${method} ${path}`),
    };
  });
};

it.effect("shows the full notification count and the operations needing attention", () =>
  Effect.gen(function* () {
    const org = "org_01m83gn9e8ef7bz15dxksj99sv";
    const ran = yield* run(["notifications", "--org", org], {
      status: 200,
      json: {
        cursor: CURSOR,
        alerts: [alert()],
        operations: [{ id: OPERATION, kind: "restore", scope: `unit:${UNIT}`, createdAt: NOW }],
        unseen: 27,
      },
    });
    assert.deepStrictEqual(ran.sent, [`GET /v1/notifications?orgId=${org}`]);
    assert.include(ran.out, "Needs attention: 27");
    assert.include(ran.out.join("\n"), ALERT);
    assert.include(ran.out.join("\n"), OPERATION);
  }),
);

describe("cli/api alert list", () => {
  it.effect("asks for open alerts, and says plainly when there are none", () =>
    Effect.gen(function* () {
      const ran = yield* run(["list"], { status: 200, json: listing([]) });
      assert.strictEqual(ran.code, EXIT.ok);
      assert.deepStrictEqual(ran.sent, ["GET /v1/alerts?state=open"]);
      assert.deepStrictEqual(ran.out, ["no open alerts"]);
      const resolved = yield* run(["list", "--state", "resolved"], {
        status: 200,
        json: listing([]),
      });
      assert.deepStrictEqual(resolved.out, ["no resolved alerts"]);
      const all = yield* run(["list", "--state", "all"], { status: 200, json: listing([]) });
      assert.deepStrictEqual(all.sent, ["GET /v1/alerts"]);
      assert.deepStrictEqual(all.out, ["no alerts"]);
    }),
  );

  it.effect("lists the most severe first, then the most recent, with the age and who saw it", () =>
    Effect.gen(function* () {
      const ran = yield* run(["list"], {
        status: 200,
        json: listing(
          [
            alert({ id: OLDER, lastRaisedAt: ago(7200) }),
            alert({
              id: NEWER,
              kind: "backup_failed",
              scope: `project:${PROJECT}`,
              subject: `volume:${VOLUME}`,
              summary: "backup of world failed",
              occurrences: 3,
              lastRaisedAt: ago(90),
              acknowledgedAt: ago(30),
              acknowledgedBy: `person:${PERSON}`,
            }),
            alert({
              id: ALERT,
              kind: "crash_loop_halted",
              severity: "critical",
              summary: "web crashed 5 times and was halted",
              lastRaisedAt: ago(86_400 * 3),
            }),
          ],
          OLDER,
        ),
      });
      assert.strictEqual(ran.code, EXIT.ok);
      const cells = Arr.map(ran.out, (line) => line.split(/ {2,}/u));
      assert.deepStrictEqual(cells, [
        ["ALERT", "SEVERITY", "KIND", "ABOUT", "COUNT", "AGE", "STATE", "SUMMARY"],
        [
          ALERT,
          "critical",
          "crash_loop_halted",
          `unit:${UNIT}`,
          "1",
          "3d",
          "open",
          "web crashed 5 times and was halted",
        ],
        [
          NEWER,
          "warning",
          "backup_failed",
          `volume:${VOLUME} in project:${PROJECT}`,
          "3",
          "1m",
          `acknowledged by person:${PERSON}`,
          "backup of world failed",
        ],
        [
          OLDER,
          "warning",
          "dependency_ready_timeout",
          `unit:${UNIT}`,
          "1",
          "2h",
          "open",
          "web started without waiting for db: it was not ready after 300 s",
        ],
        [`(older: --before ${OLDER})`],
      ]);
    }),
  );

  it.effect("narrows to one place, pages and limits, and refuses two places", () =>
    Effect.gen(function* () {
      const ran = yield* run(
        ["list", "--unit", UNIT, "--state", "open", "--before", OLDER, "--limit", "5"],
        { status: 200, json: listing([]) },
      );
      assert.deepStrictEqual(ran.sent, [
        `GET /v1/alerts?scope=unit%3A${UNIT}&state=open&before=${OLDER}&limit=5`,
      ]);
      const node_ = yield* run(["list", "--node"], { status: 200, json: listing([]) });
      assert.deepStrictEqual(node_.sent, ["GET /v1/alerts?scope=node&state=open"]);
      const two = yield* run(["list", "--unit", UNIT, "--node"], {
        status: 200,
        json: listing([]),
      });
      assert.strictEqual(two.code, EXIT.invalid);
      assert.deepStrictEqual(two.sent, []);
      const state = yield* run(["list", "--state", "closed"], {
        status: 200,
        json: listing([]),
      });
      assert.strictEqual(state.code, EXIT.invalid);
    }),
  );

  it.effect("prints the wire format with --json", () =>
    Effect.gen(function* () {
      const ran = yield* run(["list", "--json"], { status: 200, json: listing([alert()]) });
      const wire = yield* parsed(ran.out.join("\n"));
      assert.deepNestedInclude(wire, {
        nextBefore: null,
        "alerts[0].id": ALERT,
        "alerts[0].kind": "dependency_ready_timeout",
      });
    }),
  );
});

describe("cli/api alert acknowledge and resolve", () => {
  it.effect("post to the alert and show the alert as it is then", () =>
    Effect.gen(function* () {
      const seen = alert({ acknowledgedAt: NOW, acknowledgedBy: `person:${PERSON}` });
      const acknowledged = yield* run(["acknowledge", ALERT], { status: 200, json: seen });
      assert.strictEqual(acknowledged.code, EXIT.ok);
      assert.deepStrictEqual(acknowledged.sent, [`POST /v1/alerts/${ALERT}/acknowledge`]);
      assert.include(acknowledged.out.join("\n"), `acknowledged: ${NOW} by person:${PERSON}`);
      assert.include(acknowledged.out.join("\n"), "detail:       dependency=db, waitedSeconds=300");

      const resolved = yield* run(["resolve", ALERT], {
        status: 200,
        json: alert({ resolvedAt: NOW }),
      });
      assert.deepStrictEqual(resolved.sent, [`POST /v1/alerts/${ALERT}/resolve`]);
      assert.include(resolved.out.join("\n"), `resolved:     ${NOW}`);
    }),
  );

  it.effect("exit 3 naming the missing right for whoever only reads the alert", () =>
    Effect.gen(function* () {
      const refused = yield* run(["resolve", ALERT], {
        status: 403,
        json: {
          type: "https://alloco.dev/problems/forbidden",
          title: "Forbidden",
          status: 403,
          missing: [{ kind: "permission", permission: "power.control", scope: `unit:${UNIT}` }],
        },
      });
      assert.strictEqual(refused.code, EXIT.denied);
      assert.include(
        refused.err.join("\n"),
        `missing: “Start, stop, restart and resolve alerts” (power.control) on server ${UNIT}`,
      );
    }),
  );

  it.effect("exit 4 for an alert that is hidden or gone, and 2 for a malformed ID", () =>
    Effect.gen(function* () {
      const missing = yield* run(["resolve", ALERT], {
        status: 404,
        json: { type: "https://alloco.dev/problems/not-found", title: "Not found", status: 404 },
      });
      assert.strictEqual(missing.code, EXIT.notFound);
      const malformed = yield* run(["acknowledge", "alert-1"], { status: 200, json: alert() });
      assert.strictEqual(malformed.code, EXIT.invalid);
      assert.deepStrictEqual(malformed.sent, []);
    }),
  );
});
