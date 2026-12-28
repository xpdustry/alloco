import { assert, describe, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import { EXIT } from "./CliErrors.ts";
import { alertJson, alloco, CURSOR, IDS, node, OPERATION, parsed } from "./TestApi.ts";

const NOW = "2026-12-09T12:00:00.000Z";
const OLDER = "alr_01m83gn9e8ef7bz15dxksj99sw";
const NEWER = "alr_01m83gn9e8ef7bz15dxksj99sx";
const ago = (seconds: number) =>
  DateTime.formatIso(DateTime.subtract(DateTime.makeUnsafe(NOW), { seconds }));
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
    return { ...ran, sent: Arr.map(fake.sent, ({ method, path }) => `${method} ${path}`) };
  });
};

describe("cli/api alert", () => {
  it.effect("shows notifications, empty states, sorting, and --json wire format", () =>
    Effect.gen(function* () {
      const notif = yield* run(["notifications", "--org", IDS.org], {
        status: 200,
        json: {
          cursor: CURSOR,
          alerts: [alertJson()],
          operations: [
            { id: OPERATION, kind: "restore", scope: `unit:${IDS.unit}`, createdAt: NOW },
          ],
          unseen: 27,
        },
      });
      assert.deepStrictEqual(notif.sent, [`GET /v1/notifications?orgId=${IDS.org}`]);
      assert.include(notif.out, "Needs attention: 27");
      assert.include(notif.out.join("\n"), OPERATION);

      for (const [args, route, expected] of [
        [["list"], "GET /v1/alerts?state=open", "no open alerts"],
        [["list", "--state", "resolved"], "GET /v1/alerts?state=resolved", "no resolved alerts"],
        [["list", "--state", "all"], "GET /v1/alerts", "no alerts"],
      ] as const) {
        const res = yield* run(args, { status: 200, json: listing([]) });
        assert.deepStrictEqual(res.sent, [route]);
        assert.deepStrictEqual(res.out, [expected]);
      }

      const sorted = yield* run(["list"], {
        status: 200,
        json: listing(
          [
            alertJson({ id: OLDER, lastRaisedAt: ago(7200) }),
            alertJson({
              id: NEWER,
              kind: "backup_failed",
              scope: `project:${IDS.project}`,
              subject: `volume:${IDS.volume}`,
              summary: "backup of world failed",
              occurrences: 3,
              lastRaisedAt: ago(90),
              acknowledgedAt: ago(30),
              acknowledgedBy: `person:${IDS.person}`,
            }),
            alertJson({
              kind: "crash_loop_halted",
              severity: "critical",
              summary: "web crashed 5 times and was halted",
              lastRaisedAt: ago(86_400 * 3),
            }),
          ],
          OLDER,
        ),
      });
      assert.deepStrictEqual(
        Arr.map(sorted.out, (line) => line.split(/ {2,}/u)),
        [
          ["ALERT", "SEVERITY", "KIND", "ABOUT", "COUNT", "AGE", "STATE", "SUMMARY"],
          [
            IDS.alert,
            "critical",
            "crash_loop_halted",
            `unit:${IDS.unit}`,
            "1",
            "3d",
            "open",
            "web crashed 5 times and was halted",
          ],
          [
            NEWER,
            "warning",
            "backup_failed",
            `volume:${IDS.volume} in project:${IDS.project}`,
            "3",
            "1m",
            `acknowledged by person:${IDS.person}`,
            "backup of world failed",
          ],
          [
            OLDER,
            "warning",
            "dependency_ready_timeout",
            `unit:${IDS.unit}`,
            "1",
            "2h",
            "open",
            "web started without waiting for db: it was not ready after 300 s",
          ],
          [`(older: --before ${OLDER})`],
        ],
      );

      const json = yield* run(["list", "--json"], { status: 200, json: listing([alertJson()]) });
      const wire = yield* parsed(json.out.join("\n"));
      assert.deepNestedInclude(wire, {
        nextBefore: null,
        "alerts[0].id": IDS.alert,
      });
    }),
  );

  it.effect("filters by scope, acknowledges, resolves, and maps errors to exit codes", () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(
        (yield* run(
          ["list", "--unit", IDS.unit, "--state", "open", "--before", OLDER, "--limit", "5"],
          { status: 200, json: listing([]) },
        )).sent,
        [`GET /v1/alerts?scope=unit%3A${IDS.unit}&state=open&before=${OLDER}&limit=5`],
      );
      assert.deepStrictEqual(
        (yield* run(["list", "--node"], { status: 200, json: listing([]) })).sent,
        ["GET /v1/alerts?scope=node&state=open"],
      );
      for (const bad of [
        ["list", "--unit", IDS.unit, "--node"],
        ["list", "--state", "closed"],
        ["acknowledge", "alert-1"],
      ]) {
        const res = yield* run(bad, { status: 200, json: listing([]) });
        assert.strictEqual(res.code, EXIT.invalid);
        assert.deepStrictEqual(res.sent, []);
      }

      const ack = yield* run(["acknowledge", IDS.alert], {
        status: 200,
        json: alertJson({ acknowledgedAt: NOW, acknowledgedBy: `person:${IDS.person}` }),
      });
      assert.include(ack.out.join("\n"), `acknowledged: ${NOW} by person:${IDS.person}`);
      const res = yield* run(["resolve", IDS.alert], {
        status: 200,
        json: alertJson({ resolvedAt: NOW }),
      });
      assert.include(res.out.join("\n"), `resolved:     ${NOW}`);

      const denied = yield* run(["resolve", IDS.alert], {
        status: 403,
        json: {
          type: "https://alloco.dev/problems/forbidden",
          title: "Forbidden",
          status: 403,
          missing: [{ kind: "permission", permission: "power.control", scope: `unit:${IDS.unit}` }],
        },
      });
      assert.strictEqual(denied.code, EXIT.denied);
      assert.include(denied.err.join("\n"), `power.control`);

      const missing = yield* run(["resolve", IDS.alert], {
        status: 404,
        json: { type: "https://alloco.dev/problems/not-found", title: "Not found", status: 404 },
      });
      assert.strictEqual(missing.code, EXIT.notFound);
    }),
  );
});
