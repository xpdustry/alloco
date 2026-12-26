/**
 * How the node runs, as admins set it in the app: `installation.node_settings_json`, with the OTLP
 * headers sealed in their own column. The log level, backups and node name apply live; the
 * OTLP exporter and the gateway's limits only at the next boot, which `pendingRestart` tracks.
 *
 * These were env in `launch.json` once. The first boot that finds no settings stored imports
 * them from there; from then on the env is ignored, with a warning naming what to remove.
 */
import { Ids, System as Wire } from "@alloco/contract";
import * as Background from "@alloco/core/fibers/Background.ts";
import * as Loops from "@alloco/core/fibers/Loops.ts";
import * as LiveLevel from "@alloco/core/observability/LiveLevel.ts";
import * as Logger from "@alloco/core/observability/Logger.ts";
import * as Telemetry from "@alloco/core/observability/Telemetry.ts";
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Layer from "effect/Layer";
import type * as LogLevel from "effect/LogLevel";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import type { SqlError } from "effect/sql";

import { CaddyContainer } from "#domains/CaddyContainer.ts";
import * as GatewayLimits from "#domains/GatewayLimits.ts";
import { type CommitFailure, CommitCoordinator } from "#store/Commit.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { Secrets } from "#store/Secrets.ts";
import { Conflict, Invalid } from "#store/StoreErrors.ts";
import { type Tx, WriteSql } from "#store/WriteSql.ts";

import * as OffsiteTarget from "./OffsiteTarget.ts";

const BOUNDS = Wire.NODE_SETTINGS_BOUNDS;
const DEFAULTS = Wire.DEFAULT_NODE_SETTINGS;

type Name = Exclude<keyof Wire.NodeSettingsUpdate, "revision">;
type MovedName = Exclude<Name, "systemBackupS3">;

/** The env each setting was read from before it moved into the app. */
export const MOVED_ENV: Readonly<Record<MovedName, string>> = {
  logLevel: "ALLOCO_LOG_LEVEL",
  keepSystemBackups: "ALLOCO_SYSTEM_BACKUPS_KEEP",
  nodeName: "ALLOCO_NODE_NAME",
  otlpEndpoint: "ALLOCO_OTLP_ENDPOINT",
  otlpHeaders: "ALLOCO_OTLP_HEADERS",
  gatewayCpuMillis: GatewayLimits.CPU_MILLIS.variable,
  gatewayMemoryMib: GatewayLimits.MEMORY_MIB.variable,
};

const MOVED_NAMES: ReadonlyArray<MovedName> = Record.keys(MOVED_ENV);
const NAMES: ReadonlyArray<Name> = [...MOVED_NAMES, "systemBackupS3"];

const Level = Wire.NodeLogLevel;
const isLevel = Schema.is(Level);

/** `node_settings_json`; a key a later release adds reads as its default here. */
const Stored = Schema.Struct({
  logLevel: Level,
  keepSystemBackups: Schema.Int,
  systemBackupS3: Schema.NullOr(OffsiteTarget.Target),
  nodeName: Schema.NullOr(Schema.String),
  otlpEndpoint: Schema.NullOr(Schema.String),
  gatewayCpuMillis: Schema.Int,
  gatewayMemoryMib: Schema.Int,
});
export type Stored = typeof Stored.Type;

/** The settings that apply on restart: `node_applied_json` keeps those a boot took on. */
const Applied = Schema.Struct({
  otlpEndpoint: Schema.NullOr(Schema.String),
  otlpHeaders: Schema.NullOr(Ids.SecretVersionId),
  gatewayCpuMillis: Schema.Int,
  gatewayMemoryMib: Schema.Int,
});
export type Applied = typeof Applied.Type;

export interface Settings extends Stored {
  readonly otlpHeaders: Ids.SecretVersionId | null;
}

export const DEFAULT_STORED: Stored = {
  logLevel: DEFAULTS.logLevel,
  keepSystemBackups: DEFAULTS.keepSystemBackups,
  systemBackupS3: null,
  nodeName: null,
  otlpEndpoint: null,
  gatewayCpuMillis: DEFAULTS.gatewayCpuMillis,
  gatewayMemoryMib: DEFAULTS.gatewayMemoryMib,
};

const RESTART_SETTINGS: Readonly<Record<Wire.NodeRestartSetting, true>> = {
  otlpEndpoint: true,
  otlpHeaders: true,
  gatewayCpuMillis: true,
  gatewayMemoryMib: true,
};

const RESTART_KEYS: ReadonlyArray<Wire.NodeRestartSetting> = Record.keys(RESTART_SETTINGS);

const LOG_LEVELS: Readonly<Record<Wire.NodeLogLevel, LogLevel.LogLevel>> = {
  trace: "Trace",
  debug: "Debug",
  info: "Info",
  warn: "Warn",
  error: "Error",
  fatal: "Fatal",
  none: "None",
};

export const logLevelOf = (level: Wire.NodeLogLevel) => LOG_LEVELS[level];

const appliedOf = (settings: Settings): Applied => ({
  otlpEndpoint: settings.otlpEndpoint,
  otlpHeaders: settings.otlpHeaders,
  gatewayCpuMillis: settings.gatewayCpuMillis,
  gatewayMemoryMib: settings.gatewayMemoryMib,
});

/** The settings that apply on restart and differ between what a boot runs with and `settings`. */
export const pendingOf = (boot: Applied, settings: Settings): Array<Wire.NodeRestartSetting> =>
  Arr.filter(RESTART_KEYS, (key) => boot[key] !== appliedOf(settings)[key]);

const isControl = (text: string) => {
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    if (code < 32 || code === 127) return true;
  }
  return false;
};

type ValidatedSetting = Exclude<MovedName, "logLevel">;
type NumericSetting = {
  readonly [K in ValidatedSetting]: NonNullable<Wire.NodeSettingsUpdate[K]> extends number
    ? K
    : never;
}[ValidatedSetting];
type TextSetting = {
  readonly [K in ValidatedSetting]: NonNullable<Wire.NodeSettingsUpdate[K]> extends string
    ? K
    : never;
}[ValidatedSetting];

const within = (name: NumericSetting) => {
  const { minimum, maximum } = BOUNDS[name];
  return (value: number) =>
    Number.isInteger(value) && value >= minimum && value <= maximum
      ? undefined
      : `is not a whole number from ${minimum} to ${maximum}`;
};

type SettingValidators = {
  readonly [K in ValidatedSetting]: (
    value: NonNullable<Wire.NodeSettingsUpdate[K]>,
  ) => string | undefined;
};

const PROBLEMS: SettingValidators = {
  nodeName: (text) => {
    if (text.trim() === "") return "cannot be blank: send null for the host's name";
    if (text.trim().length > BOUNDS.nodeName.maxLength) {
      return `is longer than ${BOUNDS.nodeName.maxLength} characters`;
    }
    return isControl(text) ? "holds a control character" : undefined;
  },
  otlpEndpoint: (text) =>
    text.length > BOUNDS.otlpEndpoint.maxLength
      ? `is longer than ${BOUNDS.otlpEndpoint.maxLength} characters`
      : Telemetry.endpointProblem(text),
  otlpHeaders: (text) =>
    text.length > BOUNDS.otlpHeaders.maxLength
      ? `is longer than ${BOUNDS.otlpHeaders.maxLength} characters`
      : Result.match(Telemetry.parseHeadersStrictly(text), {
          onFailure: (reason) => reason,
          onSuccess: () => undefined,
        }),
  keepSystemBackups: within("keepSystemBackups"),
  gatewayCpuMillis: within("gatewayCpuMillis"),
  gatewayMemoryMib: within("gatewayMemoryMib"),
};

const TEXT_SETTINGS: ReadonlyArray<TextSetting> = ["nodeName", "otlpEndpoint", "otlpHeaders"];
const NUMERIC_SETTINGS: ReadonlyArray<NumericSetting> = [
  "keepSystemBackups",
  "gatewayCpuMillis",
  "gatewayMemoryMib",
];

const invalid = (name: Name | `systemBackupS3/${string}`, problem: string) =>
  Invalid.make({
    code: "invalid_node_settings",
    detail: `${name.replace("/", ".")} ${problem}.`,
    pointer: `/${name}`,
  });

/** What `launch.json` held: each moved setting it set and could be read, and why the others not. */
export const importOf = (env: Readonly<Record<string, string | undefined>>) => {
  const given = Arr.filter(
    Arr.map(MOVED_NAMES, (name) => [name, MOVED_ENV[name]] as const),
    ([, variable]) => (env[variable] ?? "").trim() !== "",
  );
  const stored: { -readonly [K in keyof Stored]: Stored[K] } = { ...DEFAULT_STORED };
  let headers: string | undefined;
  const taken: Array<string> = [];
  const refused: Array<string> = [];
  for (const [name, variable] of given) {
    const text = (env[variable] ?? "").trim();
    const problem = ((): string | undefined => {
      switch (name) {
        case "logLevel": {
          const level = text.toLowerCase() === "warning" ? "warn" : text.toLowerCase();
          if (!isLevel(level))
            return "is not one of trace, debug, info, warn, error, fatal or none";
          stored.logLevel = level;
          return undefined;
        }
        case "nodeName": {
          const problem = PROBLEMS.nodeName(text);
          if (problem === undefined) stored.nodeName = text;
          return problem;
        }
        case "otlpEndpoint": {
          const problem = PROBLEMS.otlpEndpoint(text);
          if (problem === undefined) stored.otlpEndpoint = text;
          return problem;
        }
        case "otlpHeaders": {
          const problem = PROBLEMS.otlpHeaders(text);
          if (problem === undefined) headers = text;
          return problem;
        }
        case "keepSystemBackups": {
          // launch.json kept at least one of any whole count: never prune more than it did.
          if (!/^-?\d+$/u.test(text)) return "is not a whole number";
          stored.keepSystemBackups = Math.min(
            Math.max(BOUNDS.keepSystemBackups.minimum, Number(text)),
            BOUNDS.keepSystemBackups.maximum,
          );
          return undefined;
        }
        case "gatewayCpuMillis":
        case "gatewayMemoryMib": {
          const value = /^\d+$/u.test(text) ? Number(text) : Number.NaN;
          const problem = PROBLEMS[name](value);
          if (problem === undefined) stored[name] = value;
          return problem;
        }
      }
    })();
    if (problem === undefined) taken.push(variable);
    else refused.push(`${variable} ${problem}`);
  }
  return {
    variables: Arr.map(given, ([, variable]) => variable),
    stored,
    headers,
    taken,
    refused,
  };
};

const Row = Schema.Struct({
  settings: Schema.NullOr(Schema.String),
  applied: Schema.NullOr(Schema.String),
  headers: Schema.NullOr(Ids.SecretVersionId),
  revision: Schema.Int,
});

const readRow = ReadSql.use((sql) =>
  sql`
    SELECT node_settings_json AS settings, node_applied_json AS applied,
      otlp_headers_secret_version_id AS headers, node_settings_revision AS revision
    FROM installation WHERE singleton = 1
  `.pipe(Rows.one(Row)),
);

const decodeStored = Schema.decodeUnknownOption(Stored);
const decodeApplied = Schema.decodeUnknownOption(Schema.fromJsonString(Applied));
const encodeStored = Schema.encodeEffect(Schema.fromJsonString(Stored));
const encodeApplied = Schema.encodeEffect(Schema.fromJsonString(Applied));

const parseJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);

/** Stored settings over the defaults, so a key this release does not know or lacks never stops a boot. */
const storedOf = (text: string | null): Stored => {
  const found = text === null ? {} : Option.getOrElse(parseJson(text), () => ({}));
  return Option.getOrElse(decodeStored({ ...DEFAULT_STORED, ...found }), () => DEFAULT_STORED);
};

const settingsOf = (row: typeof Row.Type): Settings => ({
  ...storedOf(row.settings),
  otlpHeaders: row.headers,
});

const appliedIn = ({ applied }: typeof Row.Type) =>
  applied === null ? Option.none() : decodeApplied(applied);

interface Shape {
  /** The settings that apply on restart as this boot took them on. */
  readonly boot: Applied;
  /**
   * Takes on the saved settings as a restart would, without one: the fake node's restart, which
   * never stops the process. A real node only takes them on by booting again.
   */
  readonly restartInPlace: Effect.Effect<void>;
  /**
   * Records `boot` as what the node runs with, once its gateway took on the limits: a rolled-back
   * node boots with the last settings that worked, never with ones it may have failed on. `write`
   * records it earlier when it saves the first edit that applies on restart.
   */
  readonly markApplied: Effect.Effect<void, CommitFailure>;
  /** The saved settings, as of the last commit. */
  readonly current: Effect.Effect<Settings>;
  readonly keepSystemBackups: Effect.Effect<number>;
  /** The node's name, or the host's while none is set. */
  readonly nodeName: Effect.Effect<string>;
  /** The OTLP headers this boot exports with, opened from their sealed copy. */
  readonly bootHeaders: Effect.Effect<Option.Option<Redacted.Redacted<Telemetry.Headers>>>;
  /** The settings as the API shows them, inside a read; `restart` and `host` are the caller's. */
  readonly read: Effect.Effect<
    Omit<Wire.NodeSettings, "restart" | "host">,
    SqlError.SqlError,
    ReadSql
  >;
  /**
   * Saves `edit` on `revision` inside the caller's commit: the result, the names of the settings
   * it changed, and the in-memory update that applies the live ones once the commit lands.
   */
  readonly write: (
    edit: Wire.NodeSettingsUpdate,
    now: number,
  ) => Effect.Effect<
    {
      readonly result: Omit<Wire.NodeSettings, "restart" | "host">;
      readonly changed: ReadonlyArray<Name>;
      readonly hotUpdates: ReadonlyArray<Effect.Effect<void>>;
    },
    Conflict | Invalid | SqlError.SqlError,
    Tx
  >;
}

export class NodeSettings extends Context.Service<NodeSettings, Shape>()(
  "alloco/system/NodeSettings",
) {}

export interface Options {
  /** The node's own env: where the settings were read from before they moved here. */
  readonly env: Readonly<Record<string, string | undefined>>;
  /** The default node name. */
  readonly hostName: string;
  /** This boot is the previous node an update or restart rolled back to. */
  readonly previous?: boolean | undefined;
}

const make = Effect.fn("NodeSettings.make")(function* (options: Options) {
  const readDb = yield* ReadDb;
  const commits = yield* CommitCoordinator;
  const secrets = yield* Secrets;
  // Absent where the node's log level does not change, as in tests.
  const installed = yield* Effect.serviceOption(LiveLevel.LiveLevel);
  const level = Option.getOrElse(installed, () =>
    LiveLevel.LiveLevel.of({ get: () => "Info", set: () => Effect.void }),
  );
  const logger = yield* Logger.Logger;

  const found = yield* readDb.read(readRow);
  const imported = importOf(options.env);
  if (found.settings === null) {
    const json = yield* Effect.orDie(encodeStored(imported.stored));
    yield* commits.commit(
      Effect.gen(function* () {
        const sql = yield* WriteSql;
        const headers =
          imported.headers === undefined
            ? null
            : yield* secrets.createVersion({
                scope: "node",
                keyName: "otlp:headers",
                plaintext: Redacted.make(imported.headers),
              });
        yield* sql`
          UPDATE installation
          SET node_settings_json = ${json}, otlp_headers_secret_version_id = ${headers}
          WHERE singleton = 1 AND node_settings_json IS NULL
        `;
        return { result: undefined };
      }),
    );
  }
  const change =
    "Change them in Node › System, with `alloco system settings set` or alloco_system_settings_set.";
  if (found.settings === null && imported.variables.length > 0) {
    yield* logger.emit(
      "node.settings.imported",
      {
        imported: imported.taken.join(", "),
        ...(imported.refused.length > 0 ? { skipped: imported.refused.join("; ") } : {}),
        remove: imported.variables.join(", "),
        detail: `These settings moved into the app: launch.json was imported once, skipping what it could not take, and is ignored from now on. Remove them from it. ${change}`,
      },
      "warn",
    );
  } else if (imported.variables.length > 0) {
    yield* logger.emit(
      "node.settings.env_ignored",
      {
        remove: imported.variables.join(", "),
        detail: `These settings moved into the app; remove them from launch.json. ${change}`,
      },
      "warn",
    );
  }

  const row = yield* readDb.read(readRow);
  const settings = settingsOf(row);
  const lastApplied = appliedIn(row);
  // A rolled-back node keeps what it ran with, not settings saved since that it may have failed on.
  const boot =
    options.previous === true && Option.isSome(lastApplied)
      ? lastApplied.value
      : appliedOf(settings);
  const bootJson = yield* Effect.orDie(encodeApplied(boot));
  const recordBoot = WriteSql.use(
    (sql) => sql`UPDATE installation SET node_applied_json = ${bootJson} WHERE singleton = 1`,
  );
  /** Without a record, a rollback after this edit would boot with the very settings that failed. */
  const recordBefore = (current: typeof Row.Type, changed: ReadonlyArray<Name>) =>
    Option.isNone(appliedIn(current)) && Arr.some(changed, (name) => name in RESTART_SETTINGS)
      ? recordBoot
      : Effect.void;
  const markApplied: Shape["markApplied"] =
    row.applied === bootJson
      ? Effect.void
      : commits.commit(Effect.as(recordBoot, { result: undefined }));
  const live = yield* Ref.make(settings);
  // What `pendingRestart` measures against: `boot`, until the fake node restarts in place.
  let running = boot;
  yield* level.set(logLevelOf(settings.logLevel));

  const viewOf = (
    saved: Settings,
    revision: number,
  ): Omit<Wire.NodeSettings, "restart" | "host"> => ({
    logLevel: saved.logLevel,
    keepSystemBackups: saved.keepSystemBackups,
    systemBackupS3:
      saved.systemBackupS3 === null ? null : OffsiteTarget.wireOf(saved.systemBackupS3),
    nodeName: saved.nodeName,
    hostName: options.hostName,
    otlpEndpoint: saved.otlpEndpoint,
    hasOtlpHeaders: saved.otlpHeaders !== null,
    gatewayCpuMillis: saved.gatewayCpuMillis,
    gatewayMemoryMib: saved.gatewayMemoryMib,
    pendingRestart: pendingOf(running, saved),
    revision,
  });

  const read: Shape["read"] = Effect.map(readRow, (found) =>
    viewOf(settingsOf(found), found.revision),
  );

  const offsiteOf = Effect.fn("NodeSettings.offsiteOf")(function* (
    given: Wire.NodeSettingsUpdate["systemBackupS3"],
    before: OffsiteTarget.Target | null,
  ) {
    if (given === undefined) return before;
    if (given === null) return null;
    const { secretAccessKey, ...shown } = given;
    const target = yield* OffsiteTarget.checked(shown).pipe(
      Effect.catchTags({
        TargetInvalid: ({ field, problem }) => invalid(`systemBackupS3/${field}`, problem),
      }),
    );
    if (secretAccessKey === undefined) {
      return before === null
        ? yield* invalid("systemBackupS3/secretAccessKey", "is required the first time")
        : { ...target, secret: before.secret };
    }
    if (/\s/u.test(secretAccessKey)) {
      return yield* invalid("systemBackupS3/secretAccessKey", "cannot contain spaces");
    }
    const secret = yield* secrets.createVersion({
      scope: "node",
      keyName: "system-backups:s3",
      plaintext: Redacted.make(secretAccessKey),
    });
    return { ...target, secret };
  });

  const write: Shape["write"] = Effect.fn("NodeSettings.write")(function* (edit, now) {
    const sql = yield* WriteSql;
    const current = yield* readRow;
    if (current.revision !== edit.revision) {
      return yield* Conflict.make({
        code: "stale_revision",
        detail: `The node settings changed since revision ${edit.revision}. Reload and retry.`,
      });
    }
    const { revision: _, ...given } = edit;
    for (const name of TEXT_SETTINGS) {
      const text = given[name];
      const problem = typeof text === "string" ? PROBLEMS[name](text) : undefined;
      if (problem !== undefined) return yield* invalid(name, problem);
    }
    for (const name of NUMERIC_SETTINGS) {
      const value = given[name];
      const problem = value === undefined ? undefined : PROBLEMS[name](value);
      if (problem !== undefined) return yield* invalid(name, problem);
    }
    const before = settingsOf(current);
    const systemBackupS3 = yield* offsiteOf(given.systemBackupS3, before.systemBackupS3);
    const stored: Stored = {
      systemBackupS3,
      logLevel: given.logLevel ?? before.logLevel,
      keepSystemBackups: given.keepSystemBackups ?? before.keepSystemBackups,
      nodeName: given.nodeName === undefined ? before.nodeName : (given.nodeName?.trim() ?? null),
      otlpEndpoint: given.otlpEndpoint === undefined ? before.otlpEndpoint : given.otlpEndpoint,
      gatewayCpuMillis: given.gatewayCpuMillis ?? before.gatewayCpuMillis,
      gatewayMemoryMib: given.gatewayMemoryMib ?? before.gatewayMemoryMib,
    };
    const headers =
      given.otlpHeaders === undefined
        ? before.otlpHeaders
        : given.otlpHeaders === null
          ? null
          : yield* secrets.createVersion({
              scope: "node",
              keyName: "otlp:headers",
              plaintext: Redacted.make(given.otlpHeaders),
            });
    const saved: Settings = { ...stored, otlpHeaders: headers };
    const changed = Arr.filter(NAMES, (key) =>
      key === "otlpHeaders"
        ? given.otlpHeaders !== undefined
        : !Equal.equals(before[key], saved[key]),
    );
    const json = yield* Effect.orDie(encodeStored(stored));
    yield* sql`
      UPDATE installation
      SET node_settings_json = ${json}, otlp_headers_secret_version_id = ${headers},
        node_settings_revision = node_settings_revision + 1, updated_at = ${now}
      WHERE singleton = 1
    `;
    yield* recordBefore(current, changed);
    if (changed.includes("systemBackupS3")) {
      yield* sql`UPDATE installation SET offsite_backups_json = NULL WHERE singleton = 1`;
    }
    return {
      result: viewOf(saved, current.revision + 1),
      changed,
      hotUpdates: [Ref.set(live, saved), level.set(logLevelOf(saved.logLevel))],
    };
  });

  const bootHeaders: Shape["bootHeaders"] =
    boot.otlpHeaders === null
      ? Effect.succeedNone
      : secrets.decryptVersion(boot.otlpHeaders).pipe(
          Effect.map((text) =>
            Result.match(Telemetry.parseHeadersStrictly(Redacted.value(text)), {
              onFailure: () => Option.none<Redacted.Redacted<Telemetry.Headers>>(),
              onSuccess: (headers) => Option.some(Redacted.make(headers)),
            }),
          ),
          Effect.catch((error) =>
            Effect.as(
              Effect.logWarning("node.settings.otlp_headers_unreadable").pipe(
                Effect.annotateLogs({ reason: error._tag }),
              ),
              Option.none(),
            ),
          ),
        );

  return NodeSettings.of({
    boot,
    restartInPlace: Effect.map(Ref.get(live), (saved) => {
      running = appliedOf(saved);
    }),
    markApplied,
    current: Ref.get(live),
    keepSystemBackups: Effect.map(Ref.get(live), (saved) => saved.keepSystemBackups),
    nodeName: Effect.map(Ref.get(live), (saved) => saved.nodeName ?? options.hostName),
    bootHeaders,
    read,
    write,
  });
});

export const layer = (options: Options) => Layer.effect(NodeSettings, make(options));

/** A node whose launch.json set none of them, as tests and the fake node run. */
export const defaults = layer({ env: {}, hostName: "alloco" });

/**
 * How often to look whether the gateway serves: every 2 s for its first minute, then every 10 s
 * for a gateway that does not come up, which may take until someone fixes it. Soon enough that an
 * update started right after it recovers rolls back to what it now runs.
 */
const APPLIED_LOOKS = Schedule.concat(
  Schedule.spaced(Duration.seconds(2)).pipe(Schedule.upTo({ times: 30 })),
  Schedule.spaced(Duration.seconds(10)),
);

/**
 * Records what this boot runs with once the gateway runs to its spec and Caddy was read running
 * this node's config since it started. A gateway that never takes the new limits leaves the record
 * at what last worked, which a rollback then boots with.
 */
export const recordApplied = Effect.gen(function* () {
  const caddyContainer = yield* CaddyContainer;
  const settings = yield* NodeSettings;
  const record = settings.markApplied.pipe(
    Effect.as(true),
    Effect.catch((error) =>
      Effect.as(Effect.logWarning("node.settings.applied_unrecorded", error), false),
    ),
  );
  yield* caddyContainer.serving.pipe(
    // A look that finds it not yet serving would only add noise.
    Effect.withTracerEnabled(false),
    Effect.flatMap((serving) => (serving ? record : Effect.succeed(false))),
    Loops.repeat({ until: (recorded) => recorded, schedule: APPLIED_LOOKS }),
    Background.forkScoped,
  );
});
