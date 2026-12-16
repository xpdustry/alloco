import { Access, Ids, Refusals, Runtime } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

import * as Client from "./Client.ts";
import * as Credentials from "./Credentials.ts";
import { CliExit, EXIT, type ExitCode, ofStatus, pathOf } from "./Exit.ts";
import * as Render from "./Render.ts";
import * as Settings from "./Settings.ts";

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

const placeOf = (scope: Access.Scope) => (scope === Access.NODE_SCOPE ? "the node" : scope);

export const describeRight = (right: Access.MissingRight) => {
  switch (right.kind) {
    case "level":
      return `${right.category} ${right.level} on ${placeOf(right.scope)}`;
    case "membership":
      return `membership in ${placeOf(right.scope)}`;
    case "person":
      return "a signed-in user (not an agent token)";
  }
};

/** `link` is the problem's `extendUrl` as a person can open it; the wire keeps it as it came. */
const detailLines = (
  problem: Readonly<Record<string, unknown>>,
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
  const missing = Option.getOrElse(decodeMissing(problem["missing"]), () => []);
  for (const right of missing) lines.push(`  missing: ${describeRight(right)}`);
  if (link !== undefined && link !== "") {
    lines.push("  the token's owner can add it at:", link);
  }
  const locks = Option.getOrElse(decodeLocks(problem["locks"]), () => []);
  if (locks.length > 0) lines.push(`  held by: ${Arr.join(locks, ", ")}`);
  return lines;
};

/** One line of advice for a refusal, by HTTP status, from the command that made the call. */
export type Hints = Readonly<Record<number, string>>;

const fromProblem = (
  problem: Readonly<Record<string, unknown>> & { readonly status: number; readonly title: string },
  hints: Hints = {},
  link?: string,
): Refusal => {
  const hint = hints[problem.status];
  return {
    code: ofStatus(problem.status),
    wire: hint === undefined ? problem : { ...problem, hint },
    lines: [
      `error: ${problem.title} (${problem.status})`,
      ...detailLines(problem, link),
      ...(hint === undefined ? [] : [`  hint: ${hint}`]),
    ],
  };
};

export const refusalOf = Effect.fn("Calls.refusalOf")(function* (error: unknown, hints: Hints) {
  const refused = yield* Refusals.read(error);
  switch (refused._tag) {
    case "problem": {
      const extendUrl = refused.problem["extendUrl"];
      const link = Predicate.isString(extendUrl)
        ? yield* Credentials.absoluteLink(extendUrl)
        : undefined;
      return fromProblem(
        { ...refused.problem, status: refused.status, title: refused.title },
        hints,
        link,
      );
    }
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
/** What an operation asked to stop may end as: anything that leaves nothing to a person. */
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

/** IDs a wait that ends badly still has to hand over, beside the operation's own. */
type Handles = Readonly<Record<string, string>>;

const handleLines = (handles: Handles) =>
  Arr.map(Object.entries(handles), ([name, id]) => `  ${name}: ${id}`);

const followUp = (operationId: Ids.OperationId) =>
  `follow it with: alloco operation wait ${operationId}`;

/** When what a command reads again and again has settled, and what it says when it stops short. */
export interface Watch<A> {
  readonly settled: (seen: A) => boolean;
  /** Said once on stderr when the first read has not settled. */
  readonly waitingFor: string;
  /** What goes on without the command, and how to pick the wait up again. */
  readonly keepsGoing: string;
  readonly followUp: string;
  readonly timedOut: (last: A | null) => Refusal;
}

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
  const poll = call(
    read.pipe(
      Effect.retry({
        while: transient,
        schedule: Schedule.exponential(interval).pipe(
          Schedule.modifyDelay(({ duration }) =>
            Effect.succeed(Duration.min(duration, Duration.seconds(5))),
          ),
          Schedule.upTo({ duration: patience }),
        ),
      }),
    ),
  ).pipe(
    Effect.tapError((error) =>
      isCliExit(error) && error.code === EXIT.failed
        ? Render.err(`  ${watch.followUp}`)
        : Effect.void,
    ),
    Effect.tap((value) => Ref.set(seen, Option.some(value))),
  );
  const polling = Effect.gen(function* () {
    let value = yield* poll;
    if (!watch.settled(value) && !(yield* Settings.Json)) yield* Render.err(watch.waitingFor);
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
            Effect.flatMap(Ref.get(seen), (last) =>
              refuseWith(watch.timedOut(Option.getOrNull(last))),
            ),
          onSome: Effect.succeed,
        }),
      ),
  });
  return yield* Effect.onInterrupt(bounded, () =>
    Render.err(`interrupted: ${watch.keepsGoing}; ${watch.followUp}`),
  );
});

/**
 * Reads `operationId` until it ended or needs attention. Stopping the wait never stops the
 * operation, and names its ID.
 */
export const operationEnd = (api: Client.V1, operationId: Ids.OperationId, handles: Handles = {}) =>
  watched(
    Effect.map(
      api.operations.getOperation({ params: { operationId } }),
      ({ operation }) => operation,
    ),
    {
      settled: (operation) => FINISHED.has(operation.state),
      waitingFor: `Waiting for operation ${operationId}…`,
      keepsGoing: `operation ${operationId} keeps going`,
      followUp: followUp(operationId),
      timedOut: (last) => {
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
    const refusal = fromProblem({ ...wire, status: problem.status, title: problem.title });
    return yield* refuseWith({
      ...refusal,
      wire: { ...refusal.wire, operationId, ...handles, ...advice },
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
export const awaitOperation = (api: Client.V1, operationId: Ids.OperationId, hint?: string) =>
  Effect.flatMap(operationEnd(api, operationId), (operation) => ended(operation, {}, DONE, hint));

/** Whether `--wait` or `--timeout` asks to follow the operation a command starts. */
export const waiting = Effect.gen(function* () {
  const asked = yield* Settings.Wait;
  const timeout = yield* Settings.Timeout;
  return asked || Option.isSome(timeout);
});

const isOperationId = Schema.is(Ids.OperationId);
const isBuildId = Schema.is(Ids.BuildId);

/** The operation an answer names: its `operationId`, or its own `id` when it is one. */
const operationNamed = (answer: unknown) => {
  if (Predicate.hasProperty(answer, "operationId") && isOperationId(answer.operationId)) {
    return Option.some(answer.operationId);
  }
  return Predicate.hasProperty(answer, "id") && isOperationId(answer.id)
    ? Option.some(answer.id)
    : Option.none();
};

const handlesOf = (answer: unknown): Handles =>
  Predicate.hasProperty(answer, "buildId") && isBuildId(answer.buildId)
    ? { buildId: answer.buildId }
    : {};

/** How `--wait` treats one command's operation. */
export interface Follow<A, E, R> {
  /** `stopped`: the command asked the operation to end, so ending short of `done` is success. */
  readonly until?: "done" | "stopped";
  /** What to answer once it ended, for an answer that described the state before. */
  readonly reread?: (
    api: Client.V1,
    answer: A,
    operation: Runtime.Operation,
  ) => Effect.Effect<A, E, R>;
}

const followed = Effect.fn("Calls.followed")(function* <A, E, R>(
  api: Client.V1,
  answer: A,
  follow: Follow<A, E, R>,
) {
  const named = operationNamed(answer);
  if (Option.isNone(named) || !(yield* waiting)) return answer;
  const handles = handlesOf(answer);
  const operation = yield* operationEnd(api, named.value, handles);
  yield* ended(operation, handles, follow.until === "stopped" ? STOPPED : DONE);
  return follow.reread === undefined ? answer : yield* call(follow.reread(api, answer, operation));
});

/** Sends a request on a fresh connection and follows its operation with `--wait`. */
export const send = <A, E, R, E2 = never, R2 = never>(
  request: (api: Client.V1) => Effect.Effect<A, E, R>,
  follow: Follow<A, E2, R2> = {},
) =>
  Effect.flatMap(Client.connect, (api) =>
    Effect.flatMap(call(request(api)), (answer) => followed(api, answer, follow)),
  );

/**
 * Sends `request` based on the revision given, or on the one `read` finds right before; refused as
 * stale, it exits 5 and is never retried.
 */
export const revise = <A, E, R, E2, R2>(
  revision: Option.Option<number>,
  read: (api: Client.V1) => Effect.Effect<number, E2, R2>,
  request: (api: Client.V1, revision: number) => Effect.Effect<A, E, R>,
) =>
  send((api) =>
    Effect.flatMap(
      Option.match(revision, { onNone: () => read(api), onSome: Effect.succeed }),
      (based) => request(api, based),
    ),
  );
