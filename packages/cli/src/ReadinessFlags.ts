/** `--ready` and `--ready-timeout`: when a run counts as ready, spelled the way the CLI takes it. */
import { Catalog } from "@alloco/contract";
import { CliError, Flag } from "effect/cli";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { usage } from "./CliErrors.ts";
import * as Seconds from "./DurationFlags.ts";

const SYNTAX = "running, docker, tcp:PORT, http:PORT[/PATH][=STATUS] or console:TEXT";

const HTTP = /^http:(?<port>\d+)(?<path>\/.*?)?(?:=(?<status>\d{3}))?$/u;
const decode = Schema.decodeUnknownEffect(Catalog.UnitReadiness);

const shapeOf = (given: string): unknown => {
  if (given === "running" || given === "docker") return { type: given };
  const tcp = /^tcp:(?<port>\d+)$/u.exec(given)?.groups;
  if (tcp !== undefined) return { type: "tcp", port: Number(tcp["port"]) };
  const http = HTTP.exec(given)?.groups;
  if (http !== undefined) {
    return {
      type: "http",
      port: Number(http["port"]),
      path: http["path"] ?? "/",
      ...(http["status"] === undefined ? {} : { expectedStatus: Number(http["status"]) }),
    };
  }
  return given.startsWith("console:") && given.length > "console:".length
    ? { type: "console", doneLine: given.slice("console:".length) }
    : undefined;
};

const invalid = (given: string, why: string) =>
  CliError.ValidationError.make({ message: `invalid --ready "${given}": ${why}` });

/** The check `given` spells, or why it is none. */
export const parse = (given: string) => {
  const shape = shapeOf(given);
  return shape === undefined
    ? Effect.fail(invalid(given, `expected ${SYNTAX}`))
    : Effect.mapError(decode(shape), (error) => invalid(given, error.message));
};

const READY_HELP = [
  "Set the readiness check for the next start. Choose running (default),",
  "docker (image HEALTHCHECK), tcp:PORT, http:PORT[/PATH][=STATUS] or console:TEXT.",
  "HTTP uses GET with / and any 2xx or 3xx response by default (e.g. http:8080/health=204).",
  "Console waits for a line containing TEXT. Dependent servers wait for this check to pass",
].join(" ");

const { min, max } = Catalog.READINESS_BOUNDS.timeoutSeconds;

export const flags = {
  ready: Flag.String("ready").pipe(
    Flag.withMetavar("CHECK"),
    Flag.withDescription(READY_HELP),
    Flag.mapEffect(parse),
    Flag.optional,
  ),
  readyTimeout: Seconds.flag(
    "ready-timeout",
    "Time allowed for readiness once startup begins (default from node settings). On timeout, alloco raises an alert, dependent servers start anyway and a waiting deploy fails. Requires a check other than running",
    { min, max },
  ).pipe(Flag.optional),
};

export interface Given {
  readonly ready: Option.Option<Catalog.UnitReadiness>;
  readonly readyTimeout: Option.Option<number>;
}

export const given = (flagged: Given) =>
  Option.isSome(flagged.ready) || Option.isSome(flagged.readyTimeout);

/** Whether the flags need the readiness already saved, because they only change its timeout. */
export const needsBase = (flagged: Given) =>
  Option.isNone(flagged.ready) && Option.isSome(flagged.readyTimeout);

const timed = (check: Catalog.UnitReadiness, timeoutSeconds: number) =>
  check.type === "running" ? undefined : { ...check, timeoutSeconds };

/**
 * The readiness the flags ask for: `--ready` as spelled, with `--ready-timeout` on it, or on its
 * own that timeout on `base`, the check the server has. `None` when they name nothing.
 */
export const overlay = Effect.fn("Readiness.overlay")(function* (
  flagged: Given,
  base: Catalog.UnitReadiness | null | undefined,
) {
  const check = Option.isSome(flagged.ready) ? flagged.ready.value : base;
  if (Option.isNone(flagged.readyTimeout)) return Option.fromNullishOr(check);
  if (check === undefined || check === null) {
    return yield* usage("--ready-timeout changes a check the server has: pass --ready too");
  }
  const withTimeout = timed(check, flagged.readyTimeout.value);
  if (withTimeout === undefined) {
    return yield* usage("--ready-timeout has no use with --ready running: pick a check to wait on");
  }
  return Option.some(withTimeout);
});

const checkOf = (readiness: Catalog.UnitReadiness) => {
  switch (readiness.type) {
    case "running":
    case "docker":
      return readiness.type;
    case "tcp":
      return `tcp:${readiness.port}`;
    case "http":
      return `http:${readiness.port}${readiness.path}${readiness.expectedStatus === undefined ? "" : `=${readiness.expectedStatus}`}`;
    case "console":
      return `console:${readiness.doneLine}`;
  }
};

const pacingOf = (readiness: Catalog.UnitReadiness): ReadonlyArray<string> => {
  switch (readiness.type) {
    case "running":
      return [];
    case "docker":
    case "console":
      return readiness.timeoutSeconds === undefined
        ? []
        : [`gives up after ${Seconds.format(readiness.timeoutSeconds)}`];
    case "tcp":
    case "http":
      return [
        ...(readiness.intervalSeconds === undefined
          ? []
          : [`every ${Seconds.format(readiness.intervalSeconds)}`]),
        ...(readiness.probeTimeoutSeconds === undefined
          ? []
          : [`probe timeout ${Seconds.format(readiness.probeTimeoutSeconds)}`]),
        ...(readiness.timeoutSeconds === undefined
          ? []
          : [`gives up after ${Seconds.format(readiness.timeoutSeconds)}`]),
      ];
  }
};

export const describe = (readiness: Catalog.UnitReadiness) => {
  const pacing = pacingOf(readiness);
  return pacing.length === 0 ? checkOf(readiness) : `${checkOf(readiness)} (${pacing.join(", ")})`;
};
