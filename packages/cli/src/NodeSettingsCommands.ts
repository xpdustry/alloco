/** How the node runs, and the restart that applies what only a restart can. */
import { System } from "@alloco/contract";
import { Command, Flag } from "effect/cli";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import * as Calls from "./ApiCalls.ts";
import * as Args from "./CliArgs.ts";
import { usage } from "./CliErrors.ts";
import * as Render from "./CliRender.ts";
import * as Input from "./FileInput.ts";
import { destinationLine } from "./OffsiteBackupCommands.ts";

const { NODE_SETTINGS_BOUNDS: BOUNDS } = System;

const RESTART = "(applies on restart)";

const pendingLine = (settings: System.NodeSettings) =>
  settings.pendingRestart.length === 0
    ? "none"
    : `${settings.pendingRestart.join(", ")}: ${
        settings.restart.supported
          ? "apply with alloco system restart"
          : `restart the node container on the host (${settings.restart.unsupportedReason ?? "-"})`
      }`;

const showSettings = Render.answer(System.NodeSettings, (settings) =>
  Render.fields([
    ["log level", settings.logLevel],
    ["system backups kept", String(settings.keepSystemBackups)],
    ["off-site backups", destinationLine(settings.systemBackupS3)],
    ["node name", settings.nodeName ?? `${settings.hostName} (the host's name)`],
    ["otlp endpoint", `${Render.orDash(settings.otlpEndpoint)} ${RESTART}`],
    ["otlp headers", `${settings.hasOtlpHeaders ? "set" : "-"} ${RESTART}`],
    ["gateway cpu", `${settings.gatewayCpuMillis} millicores ${RESTART}`],
    ["gateway memory", `${settings.gatewayMemoryMib} MiB ${RESTART}`],
    ["pending restart", pendingLine(settings)],
    ["revision", String(settings.revision)],
  ]),
);

const settingsGet = Command.make("get", {}, () =>
  Calls.read((api) => api.system.getNodeSettings(), showSettings),
).pipe(
  Command.withDescription(
    "Show how the node runs: log level, system backups kept and node name apply live; the OTLP exporter and gateway limits on restart. The OTLP headers never show (node.settings)",
  ),
);

const between = (minimum: number, maximum: number) =>
  Schema.Int.check(Schema.isBetween({ minimum, maximum }));

const bounded = (
  name: string,
  bounds: { readonly minimum: number; readonly maximum: number },
  description: string,
) =>
  Flag.Int(name).pipe(
    Flag.withDescription(`${description}, ${bounds.minimum} to ${bounds.maximum}`),
    Flag.mapEffect(Args.parse(between(bounds.minimum, bounds.maximum), `--${name}`)),
    Flag.optional,
  );

const clearing = (name: string, description: string) =>
  Flag.Boolean(name).pipe(Flag.withDescription(description), Flag.withDefault(false));

/** `given`, `null` when `clear`, else left out; both at once is a mistake. */
const either = <A>(name: string, given: Option.Option<A>, clear: boolean) =>
  Option.isSome(given) && clear
    ? usage(`pass either --${name} or --clear-${name}, not both`)
    : Effect.succeed(clear ? Option.some(null) : given);

const settingsSet = Command.make(
  "set",
  {
    logLevel: Flag.Literals("log-level", System.NodeLogLevel.literals).pipe(
      Flag.withDescription("The least severe line the node logs and exports; applies live"),
      Flag.optional,
    ),
    keepSystemBackups: bounded(
      "keep-system-backups",
      BOUNDS.keepSystemBackups,
      "Scheduled alloco.db backups to keep; applies live",
    ),
    nodeName: Flag.String("node-name").pipe(
      Flag.withMetavar("NAME"),
      Flag.withDescription(
        `The name the node shows itself by, up to ${BOUNDS.nodeName.maxLength} characters; applies live, and to exported telemetry on restart`,
      ),
      Flag.optional,
    ),
    clearNodeName: clearing("clear-node-name", "Show the host's name again"),
    otlpEndpoint: Flag.String("otlp-endpoint").pipe(
      Flag.withMetavar("URL"),
      Flag.withDescription(
        "The OTLP/HTTP collector to export traces, metrics and logs to, without credentials; applies on restart",
      ),
      Flag.optional,
    ),
    clearOtlpEndpoint: clearing("clear-otlp-endpoint", "Stop exporting, on restart"),
    ...Input.secretFlags(
      "otlp-headers",
      "the OTLP headers, as Key=Value pairs separated by commas (sealed, never shown; applies on restart)",
    ),
    clearOtlpHeaders: clearing("clear-otlp-headers", "Remove the stored OTLP headers, on restart"),
    gatewayCpuMillis: bounded(
      "gateway-cpu-millis",
      BOUNDS.gatewayCpuMillis,
      "The gateway's CPU limit in thousandths of a CPU; applies on restart, which recreates the gateway and drops traffic for a few seconds",
    ),
    gatewayMemoryMib: bounded(
      "gateway-memory-mib",
      BOUNDS.gatewayMemoryMib,
      "The gateway's memory limit in MiB; applies on restart, which recreates the gateway and drops traffic for a few seconds",
    ),
    revision: Args.revision,
  },
  (args) =>
    Effect.gen(function* () {
      const nodeName = yield* either("node-name", args.nodeName, args.clearNodeName);
      const otlpEndpoint = yield* either(
        "otlp-endpoint",
        args.otlpEndpoint,
        args.clearOtlpEndpoint,
      );
      const read = yield* Input.secret("otlp-headers", { file: args.file, env: args.env });
      const otlpHeaders = yield* either(
        "otlp-headers-file or --otlp-headers-env",
        Option.map(read, Redacted.value),
        args.clearOtlpHeaders,
      );
      const edit = {
        ...Args.some("logLevel", args.logLevel),
        ...Args.some("keepSystemBackups", args.keepSystemBackups),
        ...Args.some("nodeName", nodeName),
        ...Args.some("otlpEndpoint", otlpEndpoint),
        ...Args.some("otlpHeaders", otlpHeaders),
        ...Args.some("gatewayCpuMillis", args.gatewayCpuMillis),
        ...Args.some("gatewayMemoryMib", args.gatewayMemoryMib),
      };
      if (Object.keys(edit).length === 0) {
        return yield* usage("pass at least one setting to change (see --help)");
      }
      const saved = yield* Calls.revise(
        args.revision,
        (api) => Effect.map(api.system.getNodeSettings(), (read) => read.revision),
        (api, revision) => api.system.updateNodeSettings({ payload: { revision, ...edit } }),
      );
      yield* showSettings(saved);
    }),
).pipe(
  Command.withDescription(
    "Change how the node runs; unset flags keep their value, and without --revision the current one is read first. Settings that apply on restart wait for alloco system restart (node.settings)",
  ),
);

export const settings = Command.make("settings").pipe(
  Command.withDescription(
    "Read and change how the node runs: its log, backups kept, name, OTLP exporter and gateway limits (node.settings)",
  ),
  Command.withSubcommands([settingsGet, settingsSet]),
);

const showRestarted = Render.answer(System.SystemRestartStarted, (started) =>
  Render.fields([
    ["restart", started.restartId],
    ["updater", started.containerId],
    [
      "next",
      "the node goes away for up to a minute and comes back with the settings that apply on restart; if it does not stay ready, it comes back as it ran before. Follow it with alloco system update status",
    ],
  ]),
);

export const restart = Command.make("restart", {}, () =>
  Calls.send((api) => api.system.restartSystem()).pipe(Effect.flatMap(showRestarted)),
).pipe(
  Command.withDescription(
    "Restart the node to apply the settings that wait for it, recreating its container with the release it runs; refused on a node install.sh did not make, and while an update runs (node.settings)",
  ),
);
