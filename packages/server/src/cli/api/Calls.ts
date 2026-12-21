import { Access, Ids, Refusals, Runtime } from "@alloco/contract";
import { MissingRights } from "@alloco/contract/pure";
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

import * as Bounded from "#fibers/Bounded.ts";
import * as Loops from "#fibers/Loops.ts";

import * as Client from "./Client.ts";
import * as Credentials from "./Credentials.ts";
import { CliExit, EXIT, type ExitCode, ofStatus, pathOf } from "./Exit.ts";
import * as Render from "./Render.ts";
import * as Settings from "./Settings.ts";
import { waits } from "./Waits.ts";

export interface Refusal {
  readonly code: ExitCode;
  readonly wire: Readonly<Record<string, unknown>>;
  readonly lines: ReadonlyArray<string>;
}

const decodeMissing = Schema.decodeUnknownOption(Schema.Array(Access.MissingRight));
const decodeLocks = Schema.decodeUnknownOption(Schema.Array(Schema.String));
const decodeIssues = Schema.decodeUnknownOption(
  Schema.Array(
    Schema.Struct({
      path: Schema.Array(Schema.Union([Schema.String, Schema.Finite])),
      message: Schema.String,
    }),
  ),
);

/** `link` is the problem's `extendUrl` as a person can open it; the wire keeps it as it came. */
const detailLines = (
  problem: Readonly<Record<string, unknown>>,
  missing: ReadonlyArray<Access.MissingRight>,
  link: string | undefined,
): ReadonlyArray<string> => {
  const lines: Array<string> = [];
  const text = (key: string, label: string) => {
    const value = problem[key];
    if (Predicate.isString(value) && value !== "") lines.push(`  ${label}: ${value}`);
  };
  text("detail", "detail");
  for (const { path, message } of Option.getOrElse(decodeIssues(problem["errors"]), () => [])) {
    lines.push(path.length === 0 ? `  ${message}` : `  ${message} at ${pathOf(path)}`);
  }
  text("code", "code");
  text("id", "id");
  text("service", "service");
  const retryAfter = problem["retryAfterSeconds"];
  if (Predicate.isNumber(retryAfter)) lines.push(`  retry after: ${retryAfter}s`);
  for (const right of missing) lines.push(`  missing: ${MissingRights.spell(right)}`);
  if (link !== undefined) {
    lines.push("  the token's owner can add it at:", link);
  }
  const locks = Option.getOrElse(decodeLocks(problem["locks"]), () => []);
  if (locks.length > 0) lines.push(`  held by: ${Arr.join(locks, ", ")}`);
  return lines;
};

/** One line of advice for a refusal, by HTTP status, from the command that made the call. */
export type Hints = Readonly<Record<number, string>>;

/** `hints` as the wire carries them: one string, each on its own line. */
const onWire = (hints: ReadonlyArray<unknown>) => {
  const given = Arr.filter(Arr.filter(hints, Predicate.isString), (hint) => hint !== "");
  return given.length === 0 ? {} : { hint: Arr.join(given, "\n") };
};

const fromProblem = Effect.fn("Calls.fromProblem")(function* (
  problem: Readonly<Record<string, unknown>> & { readonly status: number; readonly title: string },
  hints: Hints,
) {
  const extendUrl = problem["extendUrl"];
  const link =
    Predicate.isString(extendUrl) && extendUrl !== ""
      ? yield* Credentials.absoluteLink(extendUrl)
      : undefined;
  const missing = Option.getOrElse(decodeMissing(problem["missing"]), () => []);
  const advice = link === undefined ? yield* Credentials.adviceOn(missing) : "";
  const given = Arr.filter([advice, hints[problem.status] ?? ""], (hint) => hint !== "");
  const refusal: Refusal = {
    code: ofStatus(problem.status),
    wire: { ...problem, ...onWire(given) },
    lines: [
      `error: ${problem.title} (${problem.status})`,
      ...detailLines(problem, missing, link),
      ...Arr.map(given, (hint) => `  hint: ${hint}`),
    ],
  };
  return refusal;
});

export const refusalOf = Effect.fn("Calls.refusalOf")(function* (error: unknown, hints: Hints) {
  const refused = yield* Refusals.read(error);
  switch (refused._tag) {
    case "problem":
      return yield* fromProblem(
        { ...refused.problem, status: refused.status, title: refused.title },
        hints,
      );
    case "status": {
      const refusal: Refusal = {
        code: ofStatus(refused.status),
        wire: { status: refused.status, title: `HTTP ${refused.status}` },
        lines: [`error: node returned HTTP ${refused.status} for ${refused.methodAndUrl}`],
      };
      return refusal;
    }
    case "unreachable": {
      const refusal: Refusal = {
        code: EXIT.failed,
        wire: { title: "unreachable", detail: refused.message },
        lines: [`error: cannot reach node: ${refused.message}`],
      };
      return refusal;
    }
    case "unreadable": {
      const refusal: Refusal = {
        code: EXIT.failed,
        wire: { title: "unexpected answer", detail: refused.message },
        lines: [`error: unreadable response from node: ${refused.message}`],
      };
      return refusal;
    }
  }
});

const refuse = Effect.fn("Calls.refuse")(function* (error: unknown, hints: Hints) {
  const refusal = yield* refusalOf(error, hints);
  return yield* refuseWith(refusal);
});

export const refuseWith = Effect.fn("Calls.refuseWith")(function* (refusal: Refusal) {
  const elsewhere =
    refusal.code === EXIT.denied && refusal.wire["status"] === 401
      ? yield* Credentials.loginElsewhere
      : Option.none<string>();
  if (yield* Settings.Json) {
    yield* Render.json({ error: refusal.wire });
  } else {
    for (const line of refusal.lines) yield* Render.err(line);
  }
  if (Option.isSome(elsewhere)) yield* Render.err(`  note: ${elsewhere.value}`);
  return yield* CliExit.make({ code: refusal.code });
});

const isCliExit = Schema.is(CliExit);

/**
 * Reports a failed `/v1` call and exits with its code; a `CliExit` the request raised itself
 * passes through. `hints` add a line of advice to the refusals of the statuses they name.
 */
export const call = <A, E, R>(request: Effect.Effect<A, E, R>, hints: Hints = {}) =>
  Effect.catchIf(
    request,
    (error) => !isCliExit(error),
    (error) => refuse(error, hints),
  );

export const read = <A, E, R, R2>(
  request: (api: Client.V1) => Effect.Effect<A, E, R>,
  show: (answer: A) => Effect.Effect<void, never, R2>,
  hints?: Hints,
) =>
  Client.connect.pipe(
    Effect.flatMap((api) => call(request(api), hints)),
    Effect.flatMap(show),
  );

const FINISHED: ReadonlySet<string> = new Set(["done", "failed", "cancelled", "needs_attention"]);
const DONE: ReadonlySet<string> = new Set(["done"]);
/** Cancellation succeeds once no more work or manual intervention is required. */
const STOPPED: ReadonlySet<string> = new Set(["done", "failed", "cancelled"]);

const encodeProblem = Schema.encodeEffect(Runtime.OperationProblem);

/** How long a command waiting on the node sleeps between reads. */
export const PollInterval = Context.Reference<Duration.Input>("alloco/cli/api/Calls/PollInterval", {
  defaultValue: () => "1 second",
});

/** How long a read of a running operation keeps retrying through node restarts and network blips. */
export const PollPatience = Context.Reference<Duration.Input>("alloco/cli/api/Calls/PollPatience", {
  defaultValue: () => "1 minute",
});

const TRANSIENT_STATUSES: ReadonlySet<number> = new Set([502, 503, 504]);

/** No answer, or a proxy that lost the node: worth reading again shortly. */
const transient = (error: unknown) =>
  Effect.map(
    Refusals.read(error),
    (refused) =>
      refused._tag === "unreachable" ||
      ((refused._tag === "status" || refused._tag === "problem") &&
        TRANSIENT_STATUSES.has(refused.status)),
  );

/** One refusal of a transient kind in a few words: the node unreachable, or a proxy's status. */
const messageOf = (refused: Refusals.Refusal) =>
  refused._tag === "unreachable" || refused._tag === "unreadable"
    ? refused.message
    : `HTTP ${refused.status}`;

/** IDs the caller needs to follow up after an interrupted wait. */
type Handles = Readonly<Record<string, string>>;

const handleLines = (handles: Handles) =>
  Arr.map(Object.entries(handles), ([name, id]) => `  ${name}: ${id}`);

const followUp = (operationId: Ids.OperationId) =>
  `follow it with: alloco operation wait ${operationId}`;

/**
 * Once the node accepts a change, a polling failure must not look like a rejection.
 * Report the last known state and IDs so the caller can resume without submitting twice.
 */
export interface Accepted<A> {
  /** The operation, and the server or build it acts on. */
  readonly handles: Handles;
  readonly stateOf: (last: A | null) => string | null;
}

/** Polling conditions and recovery instructions for a command. */
export interface Watch<A> {
  readonly settled: (seen: A) => boolean;
  /** Said once on stderr, on a terminal, when the first read has not settled. */
  readonly waitingFor: (first: A) => string;
  /** What goes on without the command, and how to pick the wait up again. */
  readonly keepsGoing: string;
  readonly followUp: string;
  /** For a wait whose subject the node accepted; without it a failed read is the command's own. */
  readonly accepted?: Accepted<A>;
  /** For a wait without `accepted`: what `--json` names when it breaks off. */
  readonly about?: (last: A | null) => Readonly<Record<string, unknown>>;
  /** For a wait without `accepted`: what `--timeout` says. */
  readonly timedOut?: (last: A | null) => Refusal;
  /** For a wait without `accepted`: what is not known once the node stays out of reach. */
  readonly unknown?: string;
}

/** Keep the same recovery details on timeout, interruption and failed reads. */
const endUnknown = <A>(
  watch: Watch<A>,
  accepted: Accepted<A>,
  reason: string,
  last: A | null,
): Refusal => {
  const state = accepted.stateOf(last);
  return {
    code: EXIT.waitTimedOut,
    wire: { title: "accepted, end unknown", reason, ...accepted.handles, state },
    lines: [
      `error: the node accepted the change but the outcome is unknown: ${reason}`,
      ...(state === null ? [] : [`  state: ${state}`]),
      ...handleLines(accepted.handles),
      `  ${watch.followUp}`,
    ],
  };
};

/** Prints a refusal as `refuseWith` does, without ending the command: for an interrupt. */
const say = Effect.fn("Calls.say")(function* (refusal: Refusal) {
  if (yield* Settings.Json) return yield* Render.json({ error: refusal.wire });
  for (const line of refusal.lines) yield* Render.err(line);
});

/** A refusal's first line, as a reason inside another: `Sign in or use a valid token (401)`. */
const reasonOf = (refusal: Refusal) => (refusal.lines[0] ?? "").replace(/^error: /u, "");

/**
 * Reads until `watch.settled`, retrying transient failures with capped backoff. `--timeout` or
 * Ctrl-C stop only the waiting, never what is waited on, and say how to follow it.
 */
export const watched = Effect.fn("Calls.watched")(function* <A, E, R>(
  read: Effect.Effect<A, E, R>,
  watch: Watch<A>,
) {
  const interval = yield* PollInterval;
  const patience = yield* PollPatience;
  const limit = yield* Settings.Timeout;
  const seen = yield* Ref.make<Option.Option<A>>(Option.none());
  const last = Effect.map(Ref.get(seen), Option.getOrNull);
  // A read that failed for good: for an accepted change its end is unknown, whatever the reason.
  const failed = Effect.fn("Calls.failed")(function* (error: unknown) {
    const gone = yield* transient(error);
    const refused = yield* Refusals.read(error);
    if (watch.accepted !== undefined) {
      const own = yield* refusalOf(error, {});
      const reason = gone ? `lost the node (${messageOf(refused)})` : reasonOf(own);
      const seenLast = yield* last;
      return yield* refuseWith(endUnknown(watch, watch.accepted, reason, seenLast));
    }
    if (!gone) return yield* refuse(error, {});
    const seenLast = yield* last;
    return yield* refuseWith({
      code: EXIT.waitTimedOut,
      wire: {
        title: "lost the node while waiting",
        detail: messageOf(refused),
        ...watch.about?.(seenLast),
      },
      lines: [
        `error: lost the node while waiting (${messageOf(refused)}); ${watch.unknown ?? "its end is unknown"}`,
        `  ${watch.followUp}`,
      ],
    });
  });
  const poll = read.pipe(
    Loops.retry({
      while: transient,
      schedule: Schedule.exponential(interval).pipe(
        Schedule.modifyDelay(({ duration }) =>
          Effect.succeed(Duration.min(duration, Duration.seconds(5))),
        ),
        Schedule.upTo({ duration: patience }),
      ),
    }),
    Effect.catchIf((error) => !isCliExit(error), failed),
    Effect.tap((value) => Ref.set(seen, Option.some(value))),
  );
  const polling = Effect.gen(function* () {
    let value = yield* poll;
    // Progress is for a person watching: on stderr, and only when it is a terminal.
    if (!watch.settled(value) && (yield* Render.InteractiveErr)) {
      yield* Render.err(watch.waitingFor(value));
    }
    while (!watch.settled(value)) {
      yield* Effect.sleep(interval);
      value = yield* poll;
    }
    return value;
  });
  const bounded = Option.match(limit, {
    onNone: () => polling,
    onSome: (duration) =>
      Effect.flatMap(
        Effect.timeoutOption(polling, duration),
        Option.match({
          onNone: () =>
            Effect.flatMap(last, (seenLast) =>
              refuseWith(
                watch.accepted === undefined
                  ? (watch.timedOut?.(seenLast) ?? {
                      code: EXIT.waitTimedOut,
                      wire: { title: "wait timed out" },
                      lines: [`error: stopped waiting; ${watch.keepsGoing}`, `  ${watch.followUp}`],
                    })
                  : endUnknown(watch, watch.accepted, "--timeout passed", seenLast),
              ),
            ),
          onSome: Effect.succeed,
        }),
      ),
  });
  const accepted = watch.accepted;
  return yield* Effect.onInterrupt(bounded, () =>
    accepted === undefined
      ? Effect.flatMap(last, (seenLast) =>
          say({
            code: EXIT.waitTimedOut,
            wire: { title: "interrupted", ...watch.about?.(seenLast) },
            lines: [`interrupted: ${watch.keepsGoing}; ${watch.followUp}`],
          }),
        )
      : Effect.flatMap(last, (seenLast) =>
          say(endUnknown(watch, accepted, "interrupted; it keeps going", seenLast)),
        ),
  );
});

/**
 * Reads `operationId` until it ended or needs attention. Stopping the wait never stops the
 * operation, and names its ID. For a change the command made (`accepted`), any way the wait
 * breaks off says so; `operation wait` reads one it did not make.
 */
export const operationEnd = (
  api: Client.V1,
  operationId: Ids.OperationId,
  handles: Handles = {},
  accepted = true,
) =>
  watched(
    Effect.map(
      api.operations.getOperation({ params: { operationId } }),
      ({ operation }) => operation,
    ),
    {
      settled: (operation) => FINISHED.has(operation.state),
      waitingFor: (operation) =>
        `Waiting for ${operation.kind} ${operationId} to end; Ctrl-C stops waiting, not the operation.`,
      keepsGoing: `operation ${operationId} keeps going`,
      followUp: followUp(operationId),
      ...(accepted
        ? {
            accepted: {
              handles: { operationId, ...handles },
              stateOf: (last: Runtime.Operation | null) => last?.state ?? null,
            },
          }
        : {
            about: (last: Runtime.Operation | null) => ({
              operationId,
              state: last?.state ?? null,
              ...handles,
            }),
            unknown: `operation ${operationId} may still be running`,
            timedOut: (last: Runtime.Operation | null) => {
              const state = last?.state ?? null;
              return {
                code: EXIT.waitTimedOut,
                wire: { title: "wait timed out", operationId, state, ...handles },
                lines: [
                  `error: stopped waiting; operation ${operationId} is ${state ?? "unread"} and keeps going`,
                  ...handleLines(handles),
                  `  ${followUp(operationId)}`,
                ],
              };
            },
          }),
    },
  );

/**
 * Exits as an operation that ended outside `accepted` says, with `hint` as a line of advice;
 * returns one inside it.
 */
export const ended = Effect.fn("Calls.ended")(function* (
  operation: Runtime.Operation,
  handles: Handles = {},
  accepted: ReadonlySet<string> = DONE,
  hint?: string,
) {
  const operationId = operation.id;
  if (accepted.has(operation.state)) return operation;
  const advice = hint === undefined ? {} : { hint };
  const hintLines = hint === undefined ? [] : [`  hint: ${hint}`];
  const problem = operation.problem;
  if (problem !== null) {
    const wire = yield* Effect.orDie(encodeProblem(problem));
    const refusal = yield* fromProblem(
      { ...wire, status: problem.status, title: problem.title },
      {},
    );
    return yield* refuseWith({
      ...refusal,
      wire: {
        ...refusal.wire,
        operationId,
        ...handles,
        ...onWire([refusal.wire["hint"], hint]),
      },
      lines: [
        ...refusal.lines,
        `  operation: ${operationId}`,
        ...handleLines(handles),
        ...hintLines,
      ],
    });
  }
  const how =
    operation.state === "needs_attention"
      ? `needs attention: alloco operation recover ${operationId} retry|abandon`
      : operation.state;
  return yield* refuseWith({
    code: EXIT.operationFailed,
    wire: {
      title: `operation ${operation.state}`,
      detail: operation.error,
      operationId,
      ...handles,
      ...advice,
    },
    lines: [
      `error: operation ${operationId} ${how}`,
      ...(operation.error === null ? [] : [`  detail: ${operation.error}`]),
      ...handleLines(handles),
      ...hintLines,
    ],
  });
});

/**
 * Follows an operation the node accepted until it ends: done returns, a refusal exits as the same
 * request refused at once would have, any other end exits 7 saying how it ended, then `hint`.
 */
export const awaitOperation = (
  api: Client.V1,
  operationId: Ids.OperationId,
  hint?: string,
  handles: Handles = {},
) =>
  Effect.flatMap(operationEnd(api, operationId, handles), (operation) =>
    ended(operation, handles, DONE, hint),
  );

/** Whether this command waits for what it starts: always, unless `--no-wait`. */
export const waiting = waits;

const isOperationId = Schema.is(Ids.OperationId);
const isBuildId = Schema.is(Ids.BuildId);
const isUnitId = Schema.is(Ids.UnitId);

/** The operation an answer names: its `operationId`, or its own `id` when it is one. */
const operationNamed = (answer: unknown) => {
  if (Predicate.hasProperty(answer, "operationId") && isOperationId(answer.operationId)) {
    return Option.some(answer.operationId);
  }
  return Predicate.hasProperty(answer, "id") && isOperationId(answer.id)
    ? Option.some(answer.id)
    : Option.none();
};

/** The server or build an answer acts on, to name when its wait ends badly. */
const handlesOf = (answer: unknown): Handles => {
  const unit =
    Predicate.hasProperty(answer, "unit") && Predicate.hasProperty(answer.unit, "id")
      ? answer.unit.id
      : Predicate.hasProperty(answer, "unitId")
        ? answer.unitId
        : undefined;
  return {
    ...(isUnitId(unit) ? { unitId: unit } : {}),
    ...(Predicate.hasProperty(answer, "buildId") && isBuildId(answer.buildId)
      ? { buildId: answer.buildId }
      : {}),
  };
};

/** How a command treats the operation it starts. */
export interface Follow<A, E, R> {
  /** `stopped`: the command asked the operation to end, so ending short of `done` is success. */
  readonly until?: "done" | "stopped";
  /** Whether the answer says nothing is left to wait for, whatever operation it names. */
  readonly over?: (answer: A) => boolean;
  /** IDs to name if the wait ends badly, beside those the answer names. */
  readonly handles?: Handles;
  /** Advice for the refusals of the request itself, by status. */
  readonly hints?: Hints;
  /** Advice for an operation that ended badly. */
  readonly hint?: string;
  /** Said once the node accepted it, before the wait: what a person needs before it ends. */
  readonly accepted?: (answer: A) => Effect.Effect<void>;
  /** What to answer once it ended, for an answer that described the state before. */
  readonly reread?: (
    api: Client.V1,
    answer: A,
    operation: Runtime.Operation,
  ) => Effect.Effect<A, E, R>;
}

/** An answer, and its operation as it ended: null when not waited on or when none ran. */
interface Outcome<A> {
  readonly answer: A;
  readonly operation: Runtime.Operation | null;
}

/** What a command not waiting says of the operation it started. */
export const startedLine = (operationId: Ids.OperationId) =>
  `started ${operationId}; ${followUp(operationId)}`;

const encodeOperation = Schema.encodeEffect(Schema.toCodecJson(Schema.NullOr(Runtime.Operation)));

const asFields = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.Unknown));

/** An operation as `--json` shows it beside an answer. */
export const operationWire = (operation: Runtime.Operation | null) =>
  Effect.orDie(encodeOperation(operation));

/**
 * Prints what a command that starts an operation answers, in one shape waited on or not: the
 * node's answer and, under `operation`, the operation as it ended (null when not waited on, or
 * when none ran). `human` gets the same.
 */
export const outcome = <S extends Schema.Codec<unknown, unknown>>(
  answer: S,
  human: (
    value: S["Type"],
    operation: Runtime.Operation | null,
    now: DateTime.Utc,
  ) => ReadonlyArray<Render.Line>,
) => {
  const encode = Schema.encodeEffect(Schema.toCodecJson(answer));
  return Effect.fn("Calls.outcome")(function* (given: Outcome<S["Type"]>) {
    if (!(yield* Settings.Json)) {
      const now = yield* DateTime.now;
      for (const line of human(given.answer, given.operation, now)) yield* Render.out(line);
      return;
    }
    const wire = yield* Effect.orDie(encode(given.answer));
    const operation = yield* operationWire(given.operation);
    return yield* Render.json(
      Option.match(asFields(wire), {
        onNone: () => ({ answer: wire, operation }),
        onSome: (fields) => ({ ...fields, operation }),
      }),
    );
  });
};

/** How often an answer is read again after its operation ended, before the one held is shown. */
const REREADS = 3;

/**
 * Follows the operation `answer` names until it ends, unless `--no-wait`, which `Client.connect`
 * already checked before anything was sent.
 */
export const followed = Effect.fn("Calls.followed")(function* <A, E = never, R = never>(
  api: Client.V1,
  answer: A,
  follow: Follow<A, E, R> = {},
) {
  const named = operationNamed(answer);
  if (Option.isNone(named) || follow.over?.(answer) === true || !(yield* waits)) {
    const unfollowed: Outcome<A> = { answer, operation: null };
    return unfollowed;
  }
  const handles = { ...handlesOf(answer), ...follow.handles };
  if (follow.accepted !== undefined) yield* follow.accepted(answer);
  const operation = yield* operationEnd(api, named.value, handles);
  yield* ended(operation, handles, follow.until === "stopped" ? STOPPED : DONE, follow.hint);
  // Done is done: a read after it that keeps failing shows the answer already held.
  const interval = yield* PollInterval;
  const reread =
    follow.reread === undefined
      ? answer
      : yield* follow.reread(api, answer, operation).pipe(
          Bounded.retry({ times: REREADS, schedule: Schedule.spaced(interval) }),
          Effect.catch((error) =>
            Effect.flatMap(refusalOf(error, {}), (refusal) =>
              Effect.as(
                Render.err(
                  `note: ${named.value} is ${operation.state}, but reading the result again failed (${reasonOf(refusal)}); showing the initial response`,
                ),
                answer,
              ),
            ),
          ),
        );
  const outcome: Outcome<A> = { answer: reread, operation };
  return outcome;
});

/**
 * Sends a request on a fresh connection and follows the operation it starts, unless `--no-wait`:
 * decided before anything is sent. Every command that changes something goes through here, so
 * one that starts an operation waits for it without asking.
 */
export const sendFollowed = <A, E, R, E2 = never, R2 = never>(
  request: (api: Client.V1) => Effect.Effect<A, E, R>,
  follow: Follow<A, E2, R2> = {},
) =>
  Effect.flatMap(Client.connect, (api) =>
    Effect.flatMap(call(request(api), follow.hints), (answer) => followed(api, answer, follow)),
  );

/** {@link sendFollowed}, for a command that prints only the answer. */
export const send = <A, E, R, E2 = never, R2 = never>(
  request: (api: Client.V1) => Effect.Effect<A, E, R>,
  follow: Follow<A, E2, R2> = {},
) => Effect.map(sendFollowed(request, follow), (outcome) => outcome.answer);

/**
 * Sends `request` based on the revision given, or on the one `read` finds right before; refused as
 * stale, it exits 5 and is never retried.
 */
export const reviseFollowed = <A, E, R, E2, R2>(
  revision: Option.Option<number>,
  read: (api: Client.V1) => Effect.Effect<number, E2, R2>,
  request: (api: Client.V1, revision: number) => Effect.Effect<A, E, R>,
) =>
  sendFollowed((api) =>
    Effect.flatMap(
      Option.match(revision, { onNone: () => read(api), onSome: Effect.succeed }),
      (based) => request(api, based),
    ),
  );

/** {@link reviseFollowed}, for a command that prints only the answer. */
export const revise = <A, E, R, E2, R2>(
  revision: Option.Option<number>,
  read: (api: Client.V1) => Effect.Effect<number, E2, R2>,
  request: (api: Client.V1, revision: number) => Effect.Effect<A, E, R>,
) => Effect.map(reviseFollowed(revision, read, request), (outcome) => outcome.answer);
