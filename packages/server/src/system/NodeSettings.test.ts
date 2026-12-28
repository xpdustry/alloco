import { System } from "@alloco/contract";
import * as LiveLevel from "@alloco/core/observability/LiveLevel.ts";
import { assert, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as LogLevel from "effect/LogLevel";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import * as CrowdSec from "#domains/CrowdSec.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { ReadSql } from "#store/ReadSql.ts";
import { Secrets } from "#store/Secrets.ts";
import * as TestStore from "#store/TestStore.ts";

import * as NodeSettings from "./NodeSettings.ts";

const SECRET = "s3cr3t-collector-token";

/** The node settings opened on the store in `directory`, setting levels into `levels`. */
const boot = (
  directory: string,
  options: Partial<NodeSettings.Options> = {},
  levels: Array<LogLevel.LogLevel> = [],
) =>
  TestStore.boot(
    NodeSettings.layer({ hostName: "host-1", ...options }).pipe(
      Layer.provideMerge(TestStore.layer(directory)),
      Layer.provideMerge(
        Layer.succeed(
          LiveLevel.LiveLevel,
          LiveLevel.LiveLevel.of({
            get: () => levels.at(-1) ?? "Info",
            set: (level) => Effect.sync(() => void levels.push(level)),
          }),
        ),
      ),
    ),
  );

/** Saves `edit` in a commit of its own, applying its live part once it lands. */
const save = Effect.fn("NodeSettingsTest.save")(function* (
  edit: Omit<System.NodeSettingsUpdate, "revision">,
) {
  const settings = yield* NodeSettings.NodeSettings;
  const commits = yield* CommitCoordinator;
  const { revision } = yield* ReadDb.use((db) => db.read(settings.read));
  return yield* commits.commit(
    Effect.map(settings.write({ ...edit, revision }, 1), (saved) => ({
      result: saved,
      hotUpdates: saved.hotUpdates,
    })),
  );
});

const textOf = Schema.encodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

const columns = ReadDb.use((db) =>
  db.read(
    ReadSql.use(
      (sql) =>
        sql`SELECT node_settings_json, node_applied_json, otlp_headers_secret_version_id FROM installation`
          .values,
    ),
  ),
);

const view = Effect.flatMap(NodeSettings.NodeSettings, ({ read }) =>
  ReadDb.use((db) => db.read(read)),
);

layer(TestStore.platform, { buildPerTest: true })("system/NodeSettings", (it) => {
  it.effect("applies the live settings at once and the others at the next boot", () =>
    Effect.gen(function* () {
      const directory = yield* TestStore.dataDir;
      const levels: Array<LogLevel.LogLevel> = [];
      yield* Effect.gen(function* () {
        const settings = yield* NodeSettings.NodeSettings;
        const fresh = yield* view;
        assert.deepInclude(fresh, { ...System.DEFAULT_NODE_SETTINGS, hostName: "host-1" });
        const saved = yield* save({
          logLevel: "warn",
          keepSystemBackups: 3,
          nodeName: "  edge  ",
          gatewayMemoryMib: 4096,
          otlpHeaders: `X-Key=${SECRET}`,
        });
        assert.sameMembers(saved.changed, [
          "logLevel",
          "keepSystemBackups",
          "nodeName",
          "otlpHeaders",
          "gatewayMemoryMib",
        ]);
        assert.deepStrictEqual(saved.result.pendingRestart, ["otlpHeaders", "gatewayMemoryMib"]);
        assert.isTrue(saved.result.hasOtlpHeaders);
        const shown = yield* textOf([saved.result, yield* columns]);
        assert.notInclude(shown, SECRET);
        const kept = yield* settings.keepSystemBackups;
        assert.strictEqual(kept, 3);
        const named = yield* settings.nodeName;
        assert.strictEqual(named, "edge");
        assert.strictEqual(settings.boot.gatewayMemoryMib, 1024);
        const back = yield* save({ nodeName: null, gatewayMemoryMib: 1024, otlpHeaders: null });
        assert.deepStrictEqual(back.result.pendingRestart, []);
        assert.isFalse(back.result.hasOtlpHeaders);
        const hostNamed = yield* settings.nodeName;
        assert.strictEqual(hostNamed, "host-1");
        yield* save({ gatewayMemoryMib: 4096, otlpHeaders: `X-Key=${SECRET}` });
      }).pipe(boot(directory, {}, levels));
      assert.deepStrictEqual(levels, ["Info", "Warn", "Warn", "Warn"]);

      yield* Effect.gen(function* () {
        const settings = yield* NodeSettings.NodeSettings;
        assert.strictEqual(settings.boot.gatewayMemoryMib, 4096);
        const headers = yield* settings.bootHeaders;
        assert.deepStrictEqual(
          Option.map(headers, Redacted.value),
          Option.some({ "X-Key": SECRET }),
        );
        const { pendingRestart } = yield* view;
        assert.deepStrictEqual(pendingRestart, []);
      }).pipe(boot(directory));
    }),
  );

  it.effect("boots a rolled-back node with what it ran with, until a node takes new settings", () =>
    Effect.gen(function* () {
      const directory = yield* TestStore.dataDir;
      const memory = Effect.map(
        NodeSettings.NodeSettings,
        (settings) => settings.boot.gatewayMemoryMib,
      );
      yield* save({ gatewayMemoryMib: 4096 }).pipe(
        Effect.andThen(save({ gatewayMemoryMib: 8192 })),
        boot(directory),
      );
      yield* Effect.gen(function* () {
        const back = yield* memory;
        assert.strictEqual(back, 1024);
        const { pendingRestart, gatewayMemoryMib } = yield* view;
        assert.deepStrictEqual(pendingRestart, ["gatewayMemoryMib"]);
        assert.strictEqual(gatewayMemoryMib, 8192);
      }).pipe(boot(directory, { previous: true }));
      const taken = yield* memory.pipe(boot(directory));
      assert.strictEqual(taken, 8192);
      // A later update that fails goes back to the settings the node took since.
      const later = yield* memory.pipe(boot(directory, { previous: true }));
      assert.strictEqual(later, 8192);
    }),
  );

  it.effect("refuses what it cannot run with, naming the field but never its value", () =>
    Effect.gen(function* () {
      const directory = yield* TestStore.dataDir;
      yield* Effect.gen(function* () {
        const refusals: ReadonlyArray<
          readonly [Omit<System.NodeSettingsUpdate, "revision">, string, string]
        > = [
          [{ otlpEndpoint: SECRET }, "/otlpEndpoint", "otlpEndpoint is not a URL."],
          [
            { otlpEndpoint: `https://u:${SECRET}@otel.example` },
            "/otlpEndpoint",
            "otlpEndpoint must not hold credentials: send them as OTLP headers.",
          ],
          [
            { otlpEndpoint: "ftp://otel.example" },
            "/otlpEndpoint",
            "otlpEndpoint must be http:// or https://.",
          ],
          [{ otlpHeaders: SECRET }, "/otlpHeaders", "otlpHeaders pair 1 is not Key=Value."],
          [
            { otlpHeaders: `a=1,X Key=${SECRET}` },
            "/otlpHeaders",
            "otlpHeaders pair 2 has no valid header name.",
          ],
          [
            { nodeName: " " },
            "/nodeName",
            "nodeName cannot be blank: send null for the host's name.",
          ],
          [{ nodeName: "x".repeat(64) }, "/nodeName", "nodeName is longer than 63 characters."],
        ];
        for (const [edit, pointer, detail] of refusals) {
          const error = yield* Effect.flip(save(edit));
          assert.deepInclude(error, {
            _tag: "Invalid",
            code: "invalid_node_settings",
            pointer,
            detail,
          });
          const errorText = yield* textOf(error);
          assert.notInclude(errorText, SECRET);
        }
        const settings = yield* NodeSettings.NodeSettings;
        const commits = yield* CommitCoordinator;
        const stale = yield* Effect.flip(
          commits.commit(
            Effect.map(settings.write({ revision: 9, logLevel: "error" }, 1), (saved) => ({
              result: saved,
            })),
          ),
        );
        assert.deepInclude(stale, { _tag: "Conflict", code: "stale_revision" });
      }).pipe(boot(directory));
    }),
  );

  it.effect(
    "seals CrowdSec's key, keeps it when only the address changes, and never shows it",
    () =>
      Effect.gen(function* () {
        const directory = yield* TestStore.dataDir;
        yield* Effect.gen(function* () {
          const secrets = yield* Secrets;
          const url = "http://127.0.0.1:8080";
          const keyless = yield* Effect.flip(save({ crowdsec: { url } }));
          assert.deepInclude(keyless, { _tag: "Invalid", pointer: "/crowdsec/key" });
          for (const [crowdsec, pointer] of [
            [{ url: `${url}/v1`, key: SECRET }, "/crowdsec/url"],
            [{ url, key: `{env.${SECRET}}` }, "/crowdsec/key"],
            [{ url, key: SECRET, appsecUrl: "7422" }, "/crowdsec/appsecUrl"],
          ] as const) {
            const error = yield* Effect.flip(save({ crowdsec }));
            assert.deepInclude(error, { _tag: "Invalid", pointer });
            const said = yield* textOf(error);
            assert.notInclude(said, SECRET);
          }

          const first = yield* save({ crowdsec: { url: `${url}/`, key: SECRET } });
          assert.deepStrictEqual(first.result.crowdsec, {
            url,
            guardPanel: false,
            appsecUrl: null,
          });
          const appsecUrl = "http://127.0.0.1:7422";
          yield* save({ crowdsec: { url, guardPanel: true, appsecUrl } });
          assert.deepStrictEqual(first.result.pendingRestart, []);
          const moved = yield* save({ crowdsec: { url: "https://crowdsec.example" } });
          assert.deepStrictEqual(moved.changed, ["crowdsec"]);
          assert.deepStrictEqual(
            moved.result.crowdsec,
            { url: "https://crowdsec.example", guardPanel: true, appsecUrl },
            "what an edit leaves out stays",
          );
          const [seen, stored] = [yield* view, yield* columns];
          const said = yield* textOf([moved.result, seen, stored]);
          assert.notInclude(said, SECRET);

          yield* TestClock.adjust("30 days");
          yield* secrets.purgeUnreferenced;
          const kept = yield* ReadDb.use((db) => db.read(CrowdSec.read));
          assert.strictEqual(kept?.url, "https://crowdsec.example");
          if (kept === null) return;
          const opened = yield* secrets.decryptVersion(kept.key);
          assert.strictEqual(Redacted.value(opened), SECRET, "a purge leaves the key in use");

          const off = yield* save({ crowdsec: null });
          assert.isNull(off.result.crowdsec);
        }).pipe(boot(directory));
      }),
  );
});
