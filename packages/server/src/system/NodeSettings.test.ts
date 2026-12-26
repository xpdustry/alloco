import { System } from "@alloco/contract";
import * as LiveLevel from "@alloco/core/observability/LiveLevel.ts";
import * as Logger from "@alloco/core/observability/Logger.ts";
import { assert, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as LogLevel from "effect/LogLevel";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import { CaddyContainer } from "#domains/CaddyContainer.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { ReadSql } from "#store/ReadSql.ts";
import { Secrets } from "#store/Secrets.ts";
import * as TestStore from "#store/TestStore.ts";
import { WriteSql } from "#store/WriteSql.ts";

import * as NodeSettings from "./NodeSettings.ts";

const SECRET = "s3cr3t-collector-token";

/** What `launch.json` held on a node installed before these settings moved into the app. */
const LAUNCH_ENV = {
  ALLOCO_LOG_LEVEL: "debug",
  ALLOCO_SYSTEM_BACKUPS_KEEP: "30",
  ALLOCO_NODE_NAME: "eu-1",
  ALLOCO_OTLP_ENDPOINT: "https://otel.example:4318",
  ALLOCO_OTLP_HEADERS: `Authorization=Bearer ${SECRET}`,
  ALLOCO_GATEWAY_CPU_MILLIS: "4000",
  ALLOCO_GATEWAY_MEMORY_MIB: "2048",
};

interface Logged {
  readonly event: string;
  readonly fields: Readonly<Record<string, unknown>>;
  readonly level: string | undefined;
}

interface Seen {
  readonly lines: Array<Logged>;
  readonly levels: Array<LogLevel.LogLevel>;
}

/** The node settings opened on the store in `directory`, logging and setting levels into `seen`. */
const opened = (directory: string, options: NodeSettings.Options, seen: Seen) =>
  NodeSettings.layer(options).pipe(
    Layer.provideMerge(TestStore.layer(directory)),
    Layer.provideMerge(
      Layer.succeed(
        Logger.Logger,
        Logger.Logger.of({
          emit: (event, fields, level) =>
            Effect.sync(() => {
              seen.lines.push({ event, fields, level });
            }),
        }),
      ),
    ),
    Layer.provideMerge(
      Layer.succeed(
        LiveLevel.LiveLevel,
        LiveLevel.LiveLevel.of({
          get: () => seen.levels.at(-1) ?? "Info",
          set: (level) =>
            Effect.sync(() => {
              seen.levels.push(level);
            }),
        }),
      ),
    ),
  );

const fresh = (): Seen => ({ lines: [], levels: [] });

const boot = (directory: string, options: NodeSettings.Options, seen: Seen = fresh()) =>
  TestStore.boot(opened(directory, options, seen));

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

layer(TestStore.platform, { buildPerTest: true })("system/NodeSettings", (it) => {
  it("reads what launch.json held, refusing what it cannot take without quoting it", () => {
    const imported = NodeSettings.importOf(LAUNCH_ENV);
    assert.deepStrictEqual(imported.stored, {
      logLevel: "debug",
      keepSystemBackups: 30,
      systemBackupS3: null,
      nodeName: "eu-1",
      otlpEndpoint: "https://otel.example:4318",
      gatewayCpuMillis: 4000,
      gatewayMemoryMib: 2048,
    });
    assert.strictEqual(imported.headers, LAUNCH_ENV.ALLOCO_OTLP_HEADERS);
    assert.deepStrictEqual(imported.refused, []);
    const refused = NodeSettings.importOf({
      ALLOCO_LOG_LEVEL: "loud",
      ALLOCO_OTLP_ENDPOINT: `https://user:${SECRET}@otel.example`,
      ALLOCO_OTLP_HEADERS: SECRET,
      ALLOCO_GATEWAY_MEMORY_MIB: "64",
      ALLOCO_SYSTEM_BACKUPS_KEEP: "",
    });
    assert.deepStrictEqual(refused.stored, NodeSettings.DEFAULT_STORED);
    assert.isUndefined(refused.headers);
    assert.deepStrictEqual(refused.variables, [
      "ALLOCO_LOG_LEVEL",
      "ALLOCO_OTLP_ENDPOINT",
      "ALLOCO_OTLP_HEADERS",
      "ALLOCO_GATEWAY_MEMORY_MIB",
    ]);
    assert.deepStrictEqual(refused.taken, []);
    assert.deepStrictEqual(refused.refused, [
      "ALLOCO_LOG_LEVEL is not one of trace, debug, info, warn, error, fatal or none",
      "ALLOCO_OTLP_ENDPOINT must not hold credentials: send them as OTLP headers",
      "ALLOCO_OTLP_HEADERS pair 1 is not Key=Value",
      "ALLOCO_GATEWAY_MEMORY_MIB is not a whole number from 128 to 65536",
    ]);
    assert.notInclude(refused.refused.join(), SECRET);
  });

  it("skips an endpoint holding a query or fragment, never quoting it", () => {
    for (const endpoint of [
      `https://otel.example:4318/?token=${SECRET}`,
      `https://otel.example:4318/#${SECRET}`,
      "https://otel.example:4318/?",
    ]) {
      const imported = NodeSettings.importOf({ ALLOCO_OTLP_ENDPOINT: endpoint });
      assert.isNull(imported.stored.otlpEndpoint);
      assert.deepStrictEqual(imported.refused, [
        "ALLOCO_OTLP_ENDPOINT must not hold a query or fragment: send credentials as OTLP headers",
      ]);
    }
  });

  it("keeps the backups and log level launch.json ran with, however many and however quiet", () => {
    const many = NodeSettings.importOf({
      ALLOCO_SYSTEM_BACKUPS_KEEP: "400",
      ALLOCO_LOG_LEVEL: "fatal",
    });
    assert.strictEqual(many.stored.keepSystemBackups, 400);
    assert.strictEqual(many.stored.logLevel, "fatal");
    assert.deepStrictEqual(many.refused, []);
    // It kept at least one of any count it was given.
    const none = NodeSettings.importOf({
      ALLOCO_SYSTEM_BACKUPS_KEEP: "0",
      ALLOCO_LOG_LEVEL: "None",
    });
    assert.strictEqual(none.stored.keepSystemBackups, 1);
    assert.strictEqual(none.stored.logLevel, "none");
    assert.strictEqual(NodeSettings.logLevelOf("none"), "None");
    assert.strictEqual(NodeSettings.logLevelOf("fatal"), "Fatal");
  });

  it.effect("says which settings it imported and which it skipped, by name only", () =>
    Effect.gen(function* () {
      const directory = yield* TestStore.dataDir;
      const seen = fresh();
      yield* Effect.gen(function* () {
        const settings = yield* NodeSettings.NodeSettings;
        const kept = yield* settings.keepSystemBackups;
        assert.strictEqual(kept, 400);
      }).pipe(
        boot(
          directory,
          {
            env: {
              ALLOCO_SYSTEM_BACKUPS_KEEP: "400",
              ALLOCO_OTLP_ENDPOINT: `https://otel.example/?token=${SECRET}`,
            },
            hostName: "host-1",
          },
          seen,
        ),
      );
      assert.strictEqual(seen.lines.length, 1);
      const [said] = seen.lines;
      assert.strictEqual(said?.event, "node.settings.imported");
      assert.strictEqual(said?.fields["imported"], "ALLOCO_SYSTEM_BACKUPS_KEEP");
      assert.strictEqual(
        said?.fields["skipped"],
        "ALLOCO_OTLP_ENDPOINT must not hold a query or fragment: send credentials as OTLP headers",
      );
      const logged = yield* textOf(seen.lines);
      assert.notInclude(logged, SECRET);
    }),
  );

  it("lists the restart settings a boot does not run with yet", () => {
    const boot: NodeSettings.Applied = {
      otlpEndpoint: null,
      otlpHeaders: null,
      gatewayCpuMillis: 2000,
      gatewayMemoryMib: 1024,
    };
    const saved = { ...NodeSettings.DEFAULT_STORED, otlpHeaders: null };
    assert.deepStrictEqual(NodeSettings.pendingOf(boot, saved), []);
    assert.deepStrictEqual(
      NodeSettings.pendingOf(boot, {
        ...saved,
        logLevel: "trace",
        nodeName: "eu-1",
        gatewayMemoryMib: 4096,
        otlpEndpoint: "http://127.0.0.1:4318",
      }),
      ["otlpEndpoint", "gatewayMemoryMib"],
    );
  });

  it.effect("imports launch.json once, seals the headers and then ignores the env", () =>
    Effect.gen(function* () {
      const directory = yield* TestStore.dataDir;
      const first = fresh();
      yield* Effect.gen(function* () {
        const settings = yield* NodeSettings.NodeSettings;
        const secrets = yield* Secrets;
        assert.deepStrictEqual(settings.boot, {
          otlpEndpoint: "https://otel.example:4318",
          otlpHeaders: settings.boot.otlpHeaders,
          gatewayCpuMillis: 4000,
          gatewayMemoryMib: 2048,
        });
        assert.isNotNull(settings.boot.otlpHeaders);
        const kept = yield* settings.keepSystemBackups;
        assert.strictEqual(kept, 30);
        const named = yield* settings.nodeName;
        assert.strictEqual(named, "eu-1");
        const opened = yield* secrets.decryptVersion(settings.boot.otlpHeaders ?? "scv_none");
        assert.strictEqual(Redacted.value(opened), LAUNCH_ENV.ALLOCO_OTLP_HEADERS);
        const headers = yield* settings.bootHeaders;
        assert.deepStrictEqual(
          Option.map(headers, Redacted.value),
          Option.some({ Authorization: `Bearer ${SECRET}` }),
        );
        const found = yield* columns;
        const stored = yield* textOf(found);
        assert.include(stored, "otel.example");
        assert.notInclude(stored, SECRET);
        const view = yield* ReadDb.use((db) => db.read(settings.read));
        assert.deepStrictEqual(view, {
          logLevel: "debug",
          keepSystemBackups: 30,
          systemBackupS3: null,
          nodeName: "eu-1",
          hostName: "host-1",
          otlpEndpoint: "https://otel.example:4318",
          hasOtlpHeaders: true,
          gatewayCpuMillis: 4000,
          gatewayMemoryMib: 2048,
          pendingRestart: [],
          revision: 1,
        });
        const viewText = yield* textOf(view);
        assert.notInclude(viewText, SECRET);
      }).pipe(boot(directory, { env: LAUNCH_ENV, hostName: "host-1" }, first));
      assert.deepStrictEqual(first.levels, ["Debug"]);
      assert.strictEqual(first.lines.length, 1);
      const [warned] = first.lines;
      assert.deepInclude(warned, { event: "node.settings.imported", level: "warn" });
      assert.strictEqual(warned?.fields["remove"], Object.keys(LAUNCH_ENV).join(", "));
      assert.strictEqual(warned?.fields["imported"], Object.keys(LAUNCH_ENV).join(", "));
      assert.notProperty(warned?.fields, "skipped");
      const logged = yield* textOf(first.lines);
      assert.notInclude(logged, SECRET);
      assert.notInclude(logged, "otel.example");

      // An edited launch.json no longer counts: the settings live in the app now.
      const second = fresh();
      yield* Effect.gen(function* () {
        const settings = yield* NodeSettings.NodeSettings;
        const stillKept = yield* settings.keepSystemBackups;
        assert.strictEqual(stillKept, 30);
        assert.strictEqual(settings.boot.gatewayCpuMillis, 4000);
      }).pipe(
        boot(
          directory,
          {
            env: {
              ...LAUNCH_ENV,
              ALLOCO_SYSTEM_BACKUPS_KEEP: "3",
              ALLOCO_GATEWAY_CPU_MILLIS: "100",
            },
            hostName: "host-1",
          },
          second,
        ),
      );
      assert.strictEqual(second.lines.length, 1);
      assert.strictEqual(second.lines[0]?.event, "node.settings.env_ignored");

      // Without them, a boot says nothing of them.
      const third = fresh();
      yield* Effect.void.pipe(boot(directory, { env: {}, hostName: "host-1" }, third));
      assert.deepStrictEqual(third.lines, []);
    }),
  );

  it.effect("starts with defaults when launch.json held none of them", () =>
    Effect.gen(function* () {
      const directory = yield* TestStore.dataDir;
      const seen = fresh();
      yield* Effect.gen(function* () {
        const settings = yield* NodeSettings.NodeSettings;
        assert.deepStrictEqual(settings.boot, {
          otlpEndpoint: null,
          otlpHeaders: null,
          gatewayCpuMillis: System.DEFAULT_NODE_SETTINGS.gatewayCpuMillis,
          gatewayMemoryMib: System.DEFAULT_NODE_SETTINGS.gatewayMemoryMib,
        });
        const kept = yield* settings.keepSystemBackups;
        assert.strictEqual(kept, 7);
        const named = yield* settings.nodeName;
        assert.strictEqual(named, "host-1");
        const none = yield* settings.bootHeaders;
        assert.isTrue(Option.isNone(none));
      }).pipe(boot(directory, { env: {}, hostName: "host-1" }, seen));
      assert.deepStrictEqual(seen.lines, []);
      assert.deepStrictEqual(seen.levels, ["Info"]);
    }),
  );

  it.effect("applies the live settings at once and the others at the next boot", () =>
    Effect.gen(function* () {
      const directory = yield* TestStore.dataDir;
      const seen = fresh();
      yield* Effect.gen(function* () {
        const settings = yield* NodeSettings.NodeSettings;
        const saved = yield* save({
          logLevel: "warn",
          keepSystemBackups: 3,
          nodeName: "  edge  ",
          gatewayMemoryMib: 4096,
          otlpHeaders: `X-Key=${SECRET}`,
        });
        assert.deepStrictEqual(saved.changed, [
          "logLevel",
          "keepSystemBackups",
          "nodeName",
          "otlpHeaders",
          "gatewayMemoryMib",
        ]);
        assert.deepStrictEqual(saved.result.pendingRestart, ["otlpHeaders", "gatewayMemoryMib"]);
        assert.isTrue(saved.result.hasOtlpHeaders);
        const savedText = yield* textOf(saved.result);
        assert.notInclude(savedText, SECRET);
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
        yield* save({ gatewayMemoryMib: 4096 });
      }).pipe(boot(directory, { env: {}, hostName: "host-1" }, seen));
      assert.deepStrictEqual(seen.levels, ["Info", "Warn", "Warn", "Warn"]);

      yield* Effect.gen(function* () {
        const settings = yield* NodeSettings.NodeSettings;
        assert.strictEqual(settings.boot.gatewayMemoryMib, 4096);
        const view = yield* ReadDb.use((db) => db.read(settings.read));
        assert.deepStrictEqual(view.pendingRestart, []);
      }).pipe(boot(directory, { env: {}, hostName: "host-1" }));
    }),
  );

  it.effect(
    "boots a rolled-back node with what it last ran with, not what it may have failed on",
    () =>
      Effect.gen(function* () {
        const directory = yield* TestStore.dataDir;
        const marked = Effect.flatMap(
          NodeSettings.NodeSettings,
          (settings) => settings.markApplied,
        );
        // The node ran, its gateway took the limits, and an admin saved new ones.
        yield* marked.pipe(
          Effect.andThen(save({ gatewayMemoryMib: 4096, otlpEndpoint: "http://127.0.0.1:4318" })),
          boot(directory, { env: {}, hostName: "host-1" }),
        );
        // The restarted node boots with them, but its gateway never runs to them.
        yield* Effect.gen(function* () {
          const settings = yield* NodeSettings.NodeSettings;
          assert.strictEqual(settings.boot.gatewayMemoryMib, 4096);
        }).pipe(boot(directory, { env: {}, hostName: "host-1" }));
        const found = yield* columns.pipe(boot(directory, { env: {}, hostName: "host-1" }));
        assert.include(String(found[0]?.[1]), '"gatewayMemoryMib":1024');
        yield* Effect.gen(function* () {
          const settings = yield* NodeSettings.NodeSettings;
          assert.strictEqual(settings.boot.gatewayMemoryMib, 1024);
          assert.isNull(settings.boot.otlpEndpoint);
          const view = yield* ReadDb.use((db) => db.read(settings.read));
          assert.deepStrictEqual(view.pendingRestart, ["otlpEndpoint", "gatewayMemoryMib"]);
          assert.strictEqual(view.gatewayMemoryMib, 4096);
        }).pipe(boot(directory, { env: {}, hostName: "host-1", previous: true }));
      }),
  );

  it.effect("rolls back past settings saved before the gateway served", () =>
    Effect.gen(function* () {
      const directory = yield* TestStore.dataDir;
      yield* Effect.andThen(
        save({ gatewayMemoryMib: 4096 }),
        // Only the first edit was made on what the node runs with.
        save({ gatewayMemoryMib: 8192 }),
      ).pipe(boot(directory, { env: {}, hostName: "host-1" }));
      const { boot: rolledBack } = yield* NodeSettings.NodeSettings.pipe(
        boot(directory, { env: {}, hostName: "host-1", previous: true }),
      );
      assert.strictEqual(rolledBack.gatewayMemoryMib, 1024);
    }),
  );

  it.effect("records what the node runs with again after the store refused it", () =>
    Effect.gen(function* () {
      const directory = yield* TestStore.dataDir;
      yield* Effect.gen(function* () {
        const statement = (text: string) =>
          CommitCoordinator.use((commits) =>
            commits.commit(
              WriteSql.use((sql) => Effect.as(sql.unsafe(text), { result: undefined })),
            ),
          );
        const recorded = Effect.gen(function* () {
          yield* TestClock.adjust("2 seconds");
          const [row] = yield* columns;
          return row?.[1] !== null;
        });
        yield* statement(`
          CREATE TRIGGER refuse BEFORE UPDATE OF node_applied_json ON installation
          BEGIN SELECT RAISE(ABORT, 'refused'); END
        `);
        yield* NodeSettings.recordApplied;
        const refused = yield* recorded;
        assert.isFalse(refused);
        yield* statement("DROP TRIGGER refuse");
        const retried = yield* recorded;
        assert.isTrue(retried);
      }).pipe(
        Effect.scoped,
        Effect.provide(Layer.mock(CaddyContainer, { serving: Effect.succeed(true) })),
        boot(directory, { env: {}, hostName: "host-1" }),
      );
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
          [
            { gatewayMemoryMib: 64 },
            "/gatewayMemoryMib",
            "gatewayMemoryMib is not a whole number from 128 to 65536.",
          ],
          [
            { gatewayCpuMillis: 64_001 },
            "/gatewayCpuMillis",
            "gatewayCpuMillis is not a whole number from 100 to 64000.",
          ],
          [
            { keepSystemBackups: 0 },
            "/keepSystemBackups",
            "keepSystemBackups is not a whole number from 1 to 100000.",
          ],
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
      }).pipe(boot(directory, { env: {}, hostName: "host-1" }));
    }),
  );
});
