/**
 * How the node runs, as admins set it: `installation.node_settings_json`, with the OTLP headers
 * sealed in a column of their own. The OTLP exporter and the gateway's limits apply at the next
 * boot, which `pendingRestart` tells; the others apply live.
 */
import { Ids, System as Wire } from "@alloco/contract";
import { bareOrigin } from "@alloco/core/http/BareOrigin.ts";
import * as LiveLevel from "@alloco/core/observability/LiveLevel.ts";
import * as Telemetry from "@alloco/core/observability/Telemetry.ts";
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Layer from "effect/Layer";
import type * as LogLevel from "effect/LogLevel";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import { isBucket, isKey } from "#backups/store/BackupDestination.ts";
import * as CrowdSec from "#domains/CrowdSec.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { Secrets } from "#store/Secrets.ts";
import { Conflict, Invalid } from "#store/StoreErrors.ts";
import { WriteSql } from "#store/WriteSql.ts";

const BOUNDS = Wire.NODE_SETTINGS_BOUNDS;

const Target = Schema.Struct({ ...Wire.SystemBackupS3.fields, secret: Ids.SecretVersionId });
/** Where off-site copies of the `alloco.db` backups go. */
export type OffsiteTarget = typeof Target.Type;

export const shownTarget = (target: OffsiteTarget): Wire.SystemBackupS3 => {
  const { secret: _, ...shown } = target;
  return shown;
};

const Stored = Schema.Struct({
  logLevel: Wire.NodeLogLevel,
  keepSystemBackups: Schema.Int,
  systemBackupS3: Schema.NullOr(Target),
  crowdsec: Schema.NullOr(CrowdSec.Stored),
  nodeName: Schema.NullOr(Schema.String),
  otlpEndpoint: Schema.NullOr(Schema.String),
  gatewayCpuMillis: Schema.Int,
  gatewayMemoryMib: Schema.Int,
});

const DEFAULTS: typeof Stored.Type = {
  ...Wire.DEFAULT_NODE_SETTINGS,
  systemBackupS3: null,
  crowdsec: null,
  nodeName: null,
  otlpEndpoint: null,
};

const AppliedJson = Schema.fromJsonString(
  Schema.Struct({
    otlpEndpoint: Schema.NullOr(Schema.String),
    otlpHeaders: Schema.NullOr(Ids.SecretVersionId),
    gatewayCpuMillis: Schema.Int,
    gatewayMemoryMib: Schema.Int,
  }),
);
type Applied = typeof AppliedJson.Type;

interface Settings extends Schema.Schema.Type<typeof Stored> {
  readonly otlpHeaders: Ids.SecretVersionId | null;
}

const RESTART_KEYS = Wire.NodeRestartSetting.literals;
const appliedOf = (settings: Settings): Applied => Struct.pick(settings, RESTART_KEYS);

const LOG_LEVELS: Readonly<Record<Wire.NodeLogLevel, LogLevel.LogLevel>> = {
  trace: "Trace",
  debug: "Debug",
  info: "Info",
  warn: "Warn",
  error: "Error",
  fatal: "Fatal",
  none: "None",
};

const tooLong = (text: string, { maxLength }: { readonly maxLength: number }) =>
  text.length > maxLength ? `is longer than ${maxLength} characters` : undefined;

const PROBLEMS = {
  nodeName: (text: string) => {
    if (text === "") return "cannot be blank: send null for the host's name";
    return /\p{Cc}/u.test(text) ? "holds a control character" : tooLong(text, BOUNDS.nodeName);
  },
  otlpEndpoint: (text: string) =>
    tooLong(text, BOUNDS.otlpEndpoint) ?? Telemetry.endpointProblem(text),
  otlpHeaders: (text: string) =>
    tooLong(text, BOUNDS.otlpHeaders) ??
    Option.getOrUndefined(Result.getFailure(Telemetry.parseHeadersStrictly(text))),
};

const invalid = (name: string, problem: string) =>
  Invalid.make({
    code: "invalid_node_settings",
    detail: `${name.replace("/", ".")} ${problem}.`,
    pointer: `/${name}`,
  });

const TARGET_TEXT = /^[\x21-\x7e]+$/u;
/** Caddy's bouncer would fill in a `{placeholder}`. */
const CROWDSEC_KEY = /^[\x21-\x7a\x7c\x7e]+$/u;

const checkedTarget = Effect.fnUntraced(function* (given: Wire.SystemBackupS3) {
  const { bucket, region, accessKeyId } = given;
  const endpoint = bareOrigin(given.endpoint);
  if (endpoint === undefined) {
    return yield* invalid(
      "systemBackupS3/endpoint",
      "is not an HTTP or HTTPS address such as https://s3.example.com, without a path or credentials",
    );
  }
  const prefix = given.prefix.trim().replaceAll(/^\/+|\/+$/gu, "");
  const problems = {
    bucket: isBucket(bucket) ? undefined : "is not a valid bucket name",
    prefix:
      prefix === "" || isKey(prefix)
        ? undefined
        : "may only contain letters, digits, dots, dashes and underscores between slashes",
    region: TARGET_TEXT.test(region) ? undefined : "cannot contain spaces or control characters",
    accessKeyId: TARGET_TEXT.test(accessKeyId)
      ? undefined
      : "cannot contain spaces or control characters",
  };
  for (const [field, problem] of Object.entries(problems)) {
    if (problem !== undefined) return yield* invalid(`systemBackupS3/${field}`, problem);
  }
  return { endpoint, region, bucket, prefix, accessKeyId };
});

const Row = Schema.Struct({
  settings: Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
  applied: Schema.NullOr(AppliedJson),
  otlpHeaders: Schema.NullOr(Ids.SecretVersionId),
  revision: Schema.Int,
});

const decodeStored = Schema.decodeUnknownEffect(Stored);
const encodeStored = Schema.encodeEffect(Schema.fromJsonString(Stored));
const encodeApplied = Schema.encodeEffect(AppliedJson);

/** Over the defaults, so that settings an older release stored never stop a boot. */
const readRow = ReadSql.use((sql) =>
  sql`
    SELECT coalesce(node_settings_json, '{}') AS settings, node_applied_json AS applied,
      otlp_headers_secret_version_id AS otlpHeaders, node_settings_revision AS revision
    FROM installation WHERE singleton = 1
  `.pipe(Rows.one(Row)),
).pipe(
  Effect.flatMap(({ settings, otlpHeaders, applied, revision }) =>
    Effect.map(
      Effect.orDie(decodeStored({ ...DEFAULTS, ...settings })),
      (stored): { settings: Settings; applied: Applied | null; revision: number } => ({
        settings: { ...stored, otlpHeaders },
        applied,
        revision,
      }),
    ),
  ),
);

export interface Options {
  /** The default node name. */
  readonly hostName: string;
  /** This boot is the previous node an update or restart rolled back to. */
  readonly previous?: boolean | undefined;
}

export class NodeSettings extends Context.Service<NodeSettings>()("alloco/system/NodeSettings", {
  make: Effect.fn("NodeSettings.make")(function* ({ hostName, previous = false }: Options) {
    const readDb = yield* ReadDb;
    const commits = yield* CommitCoordinator;
    const secrets = yield* Secrets;
    // Absent where the node's log level does not change, as in tests.
    const level = yield* Effect.serviceOption(LiveLevel.LiveLevel);
    const setLevel = (to: Wire.NodeLogLevel) =>
      Option.match(level, { onNone: () => Effect.void, onSome: ({ set }) => set(LOG_LEVELS[to]) });

    const { settings, applied } = yield* readDb.read(readRow);
    // It goes back to what it ran with, not to settings that its replacement may have failed on.
    const boot = previous && applied !== null ? applied : appliedOf(settings);
    const bootJson = yield* Effect.orDie(encodeApplied(boot));
    if (!previous && applied !== null) {
      yield* commits.commit(
        WriteSql.use((sql) =>
          Effect.as(sql`UPDATE installation SET node_applied_json = NULL`, { result: undefined }),
        ),
      );
    }
    const live = yield* Ref.make(settings);
    let running = boot;
    yield* setLevel(settings.logLevel);

    const viewOf = (
      { systemBackupS3, crowdsec, otlpHeaders, ...shown }: Settings,
      revision: number,
    ): Omit<Wire.NodeSettings, "restart" | "host"> => ({
      ...shown,
      systemBackupS3: systemBackupS3 === null ? null : shownTarget(systemBackupS3),
      crowdsec: crowdsec === null ? null : Struct.omit(crowdsec, ["key"]),
      hostName,
      hasOtlpHeaders: otlpHeaders !== null,
      pendingRestart: Arr.filter(
        RESTART_KEYS,
        (key) => running[key] !== { ...shown, otlpHeaders }[key],
      ),
      revision,
    });

    const seal = (keyName: string, plaintext: string) =>
      secrets.createVersion({ scope: "node", keyName, plaintext: Redacted.make(plaintext) });

    const offsiteOf = Effect.fn("NodeSettings.offsiteOf")(function* (
      { secretAccessKey, ...shown }: Wire.SystemBackupS3Update,
      before: OffsiteTarget | null,
    ) {
      const target = yield* checkedTarget(shown);
      if (secretAccessKey === undefined && before !== null) {
        return { ...target, secret: before.secret };
      }
      if (secretAccessKey === undefined || /\s/u.test(secretAccessKey)) {
        return yield* invalid(
          "systemBackupS3/secretAccessKey",
          secretAccessKey === undefined ? "is required the first time" : "cannot contain spaces",
        );
      }
      return { ...target, secret: yield* seal("system-backups:s3", secretAccessKey) };
    });

    const crowdsecOf = Effect.fn("NodeSettings.crowdsecOf")(function* (
      { url, key, ...given }: Wire.CrowdSecUpdate,
      before: CrowdSec.Stored | null,
    ) {
      const originOf = (field: string, address: string, example: string) => {
        const origin = bareOrigin(address);
        return origin === undefined
          ? invalid(
              `crowdsec/${field}`,
              `is not an HTTP or HTTPS address such as ${example}, without a path or credentials`,
            )
          : Effect.succeed(origin);
      };
      const { guardPanel = before?.guardPanel ?? false, appsecUrl = before?.appsecUrl ?? null } =
        given;
      const shown = {
        url: yield* originOf("url", url, "http://127.0.0.1:8080"),
        guardPanel,
        appsecUrl:
          appsecUrl === null
            ? null
            : yield* originOf("appsecUrl", appsecUrl, "http://127.0.0.1:7422"),
      };
      if (key === undefined && before !== null) return { ...shown, key: before.key };
      if (key === undefined || !CROWDSEC_KEY.test(key)) {
        return yield* invalid(
          "crowdsec/key",
          key === undefined
            ? "is required the first time"
            : "cannot contain spaces, braces or control characters",
        );
      }
      return { ...shown, key: yield* seal("crowdsec:key", key) };
    });

    /** Saves `edit` inside the caller's commit; `hotUpdates` applies it once that lands. */
    const write = Effect.fn("NodeSettings.write")(function* (
      edit: Wire.NodeSettingsUpdate,
      now: number,
    ) {
      const sql = yield* WriteSql;
      const { settings: before, revision } = yield* readRow;
      if (revision !== edit.revision) {
        return yield* Conflict.make({
          code: "stale_revision",
          detail: `The node settings changed since revision ${edit.revision}. Reload and retry.`,
        });
      }
      const { revision: _, otlpHeaders, systemBackupS3, crowdsec, ...rest } = edit;
      const given = {
        ...rest,
        ...(typeof rest.nodeName === "string" ? { nodeName: rest.nodeName.trim() } : {}),
      };
      for (const name of ["nodeName", "otlpEndpoint", "otlpHeaders"] as const) {
        const text = { ...given, otlpHeaders }[name];
        const problem = typeof text === "string" ? PROBLEMS[name](text) : undefined;
        if (problem !== undefined) return yield* invalid(name, problem);
      }
      const headers =
        otlpHeaders === undefined
          ? before.otlpHeaders
          : otlpHeaders === null
            ? null
            : yield* seal("otlp:headers", otlpHeaders);
      const offsite =
        systemBackupS3 === undefined
          ? before.systemBackupS3
          : systemBackupS3 === null
            ? null
            : yield* offsiteOf(systemBackupS3, before.systemBackupS3);
      const guard =
        crowdsec === undefined
          ? before.crowdsec
          : crowdsec === null
            ? null
            : yield* crowdsecOf(crowdsec, before.crowdsec);
      const saved: Settings = {
        ...before,
        ...given,
        crowdsec: guard,
        otlpHeaders: headers,
        systemBackupS3: offsite,
      };
      const changed = Struct.keys(saved).filter((key) => !Equal.equals(before[key], saved[key]));
      const stored = Struct.omit(saved, ["otlpHeaders"]);
      const json = yield* Effect.orDie(encodeStored(stored));
      yield* sql`
        UPDATE installation
        SET node_settings_json = ${json}, otlp_headers_secret_version_id = ${headers},
          node_applied_json = ${bootJson}, node_settings_revision = node_settings_revision + 1,
          updated_at = ${now}
      `;
      if (changed.includes("systemBackupS3")) {
        yield* sql`UPDATE installation SET offsite_backups_json = NULL`;
      }
      return {
        result: viewOf(saved, revision + 1),
        changed,
        hotUpdates: [Ref.set(live, saved), setLevel(saved.logLevel)],
      };
    });

    return {
      /** The settings that apply on restart, as this boot took them on. */
      boot,
      /** For the fake node, whose restart never stops the process. */
      restartInPlace: Effect.map(Ref.get(live), (saved) => {
        running = appliedOf(saved);
      }),
      current: Ref.get(live),
      keepSystemBackups: Effect.map(Ref.get(live), (saved) => saved.keepSystemBackups),
      nodeName: Effect.map(Ref.get(live), (saved) => saved.nodeName ?? hostName),
      bootHeaders:
        boot.otlpHeaders === null
          ? Effect.succeedNone
          : secrets.decryptVersion(boot.otlpHeaders).pipe(
              Effect.map((text) => Telemetry.parseHeadersStrictly(Redacted.value(text))),
              Effect.map(Result.map(Redacted.make)),
              Effect.map(Result.getSuccess),
              Effect.catch((error) =>
                Effect.as(
                  Effect.logWarning("node.settings.otlp_headers_unreadable", error._tag),
                  Option.none(),
                ),
              ),
            ),
      read: Effect.map(readRow, (row) => viewOf(row.settings, row.revision)),
      write,
    };
  }),
}) {}

export const layer = (options: Options) => Layer.effect(NodeSettings, NodeSettings.make(options));

/** The settings of tests and the fake node. */
export const defaults = layer({ hostName: "alloco" });
