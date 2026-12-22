/**
 * What the CLI and the MCP server make alike of the node's answers to `/v1` calls: the rights a
 * refusal names, the link it carries, a node briefly out of reach, the operation a change started
 * and the servers it left to restart.
 */
import * as Arr from "effect/Array";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

import { MissingRight } from "./Access.ts";
import type { PendingRestartReason, Unit } from "./Catalog.ts";
import * as Ids from "./Ids.ts";
import * as Refusals from "./Refusals.ts";

const decodeMissing = Schema.decodeUnknownOption(Schema.Array(MissingRight));

/** The rights a refusal names as missing; none when it names none, or none it can read. */
export const missingOf = (problem: Readonly<Record<string, unknown>>) =>
  Option.getOrElse(decodeMissing(problem["missing"]), (): ReadonlyArray<MissingRight> => []);

/**
 * `link` as a person can open it: the node leaves a link relative until it knows its public
 * address, for the client to resolve against the node it called.
 */
export const absoluteLink = (link: string, origin: string | undefined) =>
  origin === undefined || origin === "" || !link.startsWith("/")
    ? link
    : new URL(link, origin).href;

const TRANSIENT_STATUSES: ReadonlySet<number> = new Set([502, 503, 504]);

/** No answer, or a proxy that lost the node: worth reading again shortly. */
export const transient = (error: unknown) =>
  Effect.map(
    Refusals.read(error),
    (refused) =>
      refused._tag === "unreachable" ||
      ((refused._tag === "status" || refused._tag === "problem") &&
        TRANSIENT_STATUSES.has(refused.status)),
  );

/** How long to wait before reading a node out of reach again: doubling from `interval`, at most 5 seconds, for `patience` in all. */
export const backoff = (interval: Duration.Input, patience: Duration.Input) =>
  Schedule.exponential(interval).pipe(
    Schedule.modifyDelay(({ duration }) =>
      Effect.succeed(Duration.min(duration, Duration.seconds(5))),
    ),
    Schedule.upTo({ duration: patience }),
  );

/** `read`, read again on {@link backoff} while the node is briefly out of reach, as when it restarts. */
export const patiently = <A, E, R>(
  read: Effect.Effect<A, E, R>,
  interval: Duration.Input,
  patience: Duration.Input,
) => Effect.retry(read, { while: transient, schedule: backoff(interval, patience) });

/** Operation states nothing more happens in until someone decides. */
export const FINISHED: ReadonlySet<string> = new Set([
  "done",
  "failed",
  "cancelled",
  "needs_attention",
]);

const isOperationId = Schema.is(Ids.OperationId);

/** The operation an answer names: its `operationId`, or its own `id` when it is one. */
export const operationNamed = (answer: unknown) => {
  if (Predicate.hasProperty(answer, "operationId") && isOperationId(answer.operationId)) {
    return Option.some(answer.operationId);
  }
  return Predicate.hasProperty(answer, "id") && isOperationId(answer.id)
    ? Option.some(answer.id)
    : Option.none();
};

/**
 * Whether a server's container runs other than it is saved, for `reason` when given: the node says
 * so only of a server with a container, since a stopped one starts as saved.
 */
export const awaitsRestart = (unit: Unit, reason?: PendingRestartReason) =>
  unit.config?.pendingRestart === true &&
  (reason === undefined || unit.config.pendingRestartReasons.includes(reason));

/** The servers among `units` that wait for a restart for `reason`. */
export const awaitingRestart = (units: ReadonlyArray<Unit>, reason: PendingRestartReason) =>
  Arr.filter(units, (unit) => awaitsRestart(unit, reason));
