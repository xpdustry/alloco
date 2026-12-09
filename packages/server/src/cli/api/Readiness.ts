/** `--ready` and `--ready-timeout`: when a run counts as ready, spelled the way the CLI takes it. */
import { Catalog } from "@alloco/contract";
import { CliError, Flag } from "effect/cli";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { usage } from "./Exit.ts";
import * as Seconds from "./Seconds.ts";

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
  "When a run counts as ready:",
  "running (its container runs; the default),",
  "docker (the image's HEALTHCHECK reports healthy),",
  "tcp:PORT (the port accepts a connection),",
  "http:PORT[/PATH][=STATUS] (a GET of PATH, / by default, answers STATUS, or any 2xx or 3xx without one; e.g. http:8080/health=204),",
  "console:TEXT (a console line holds TEXT).",
  "It applies from the next start and replaces the whole check.",
  "Servers that start after this one (startsAfter) wait for it to be ready, up to its timeout, then start anyway and an alert says so",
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
    "How long after its turn to start a server may take to be ready before the ones after it start anyway (default: the node's start settings); on its own, changes the check it has",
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

const PACING: ReadonlyArray<readonly [string, string]> = [
  ["intervalSeconds", "every"],
  ["probeTimeoutSeconds", "probe timeout"],
  ["timeoutSeconds", "gives up after"],
];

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

/** The check as `--ready` spells it, with the pacing it carries: `http:8080/health=204 (gives up after 5m)`. */
export const describe = (readiness: Catalog.UnitReadiness) => {
  const pacing = PACING.flatMap(([key, label]) => {
    const seconds: unknown = Object.entries(readiness).find(([name]) => name === key)?.[1];
    return typeof seconds === "number" ? [`${label} ${Seconds.format(seconds)}`] : [];
  });
  return pacing.length === 0 ? checkOf(readiness) : `${checkOf(readiness)} (${pacing.join(", ")})`;
};
