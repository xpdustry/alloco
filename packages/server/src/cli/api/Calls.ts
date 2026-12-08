import { Access, Errors, Ids, Refusals, Runtime } from "@alloco/contract";
import * as Arr from "effect/Array";
import { Flag } from "effect/cli";
import * as Console from "effect/Console";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

import { parse } from "./Args.ts";
import * as Client from "./Client.ts";
import { CliExit, EXIT, type ExitCode, ofStatus } from "./Exit.ts";
import * as Render from "./Render.ts";
import * as Settings from "./Settings.ts";

export const approval = Flag.String("approval").pipe(
  Flag.withMetavar("REQUEST"),
  Flag.withDescription("Approved request ID (req_...) to retry a gated command"),
  Flag.mapEffect(parse(Ids.RequestId)),
  Flag.optional,
);

interface Refusal {
  readonly code: ExitCode;
  readonly wire: Readonly<Record<string, unknown>>;
  readonly lines: ReadonlyArray<string>;
}

const decodeMissing = Schema.decodeUnknownOption(Schema.Array(Access.MissingRight));
const decodeLocks = Schema.decodeUnknownOption(Schema.Array(Schema.String));

export const describeRight = (right: Access.MissingRight) => {
  switch (right.kind) {
    case "level":
      return `${right.category} ${right.level} on ${right.scope}`;
    case "membership":
      return `membership in ${right.scope}`;
    case "nodeAdmin":
      return "node admin";
    case "person":
      return "a signed-in user (not an agent token)";
  }
};

const detailLines = (problem: Readonly<Record<string, unknown>>): ReadonlyArray<string> => {
  const lines: Array<string> = [];
  const text = (key: string, label: string) => {
    const value = problem[key];
    if (Predicate.isString(value) && value !== "") lines.push(`  ${label}: ${value}`);
  };
  text("detail", "detail");
  text("code", "code");
  text("id", "id");
  text("requestId", "request");
  text("service", "service");
  const retryAfter = problem["retryAfterSeconds"];
  if (Predicate.isNumber(retryAfter)) lines.push(`  retry after: ${retryAfter}s`);
  const missing = Option.getOrElse(decodeMissing(problem["missing"]), () => []);
  for (const right of missing) lines.push(`  missing: ${describeRight(right)}`);
  const locks = Option.getOrElse(decodeLocks(problem["locks"]), () => []);
  if (locks.length > 0) lines.push(`  held by: ${Arr.join(locks, ", ")}`);
  return lines;
};

const fromProblem = (
  problem: Readonly<Record<string, unknown>> & { readonly status: number; readonly title: string },
): Refusal => ({
  code: ofStatus(problem.status),
  wire: problem,
  lines: [`error: ${problem.title} (${problem.status})`, ...detailLines(problem)],
});

const refusalOf = Effect.fn("Calls.refusalOf")(function* (error: unknown) {
  const refused = yield* Refusals.read(error);
  switch (refused._tag) {
    case "problem":
      return fromProblem({ ...refused.problem, status: refused.status, title: refused.title });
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

const refuse = Effect.fn("Calls.refuse")(function* (error: unknown) {
  const refusal = yield* refusalOf(error);
  return yield* refuseWith(refusal);
});

const refuseWith = Effect.fn("Calls.refuseWith")(function* (refusal: Refusal) {
  if (yield* Settings.Json) {
    yield* Render.json({ error: refusal.wire });
  } else {
    for (const line of refusal.lines) yield* Console.error(line);
  }
  return yield* CliExit.make({ code: refusal.code });
});

const isCliExit = Schema.is(CliExit);

/** Reports a failed `/v1` call and exits with its code; a `CliExit` the request raised itself passes through. */
export const call = <A, E, R>(request: Effect.Effect<A, E, R>) =>
  Effect.catchIf(request, (error) => !isCliExit(error), refuse);

const isApproval = Schema.is(Errors.ApprovalPending);

const pending = Effect.fn("Calls.pending")(function* (
  api: Client.V1,
  answered: Errors.ApprovalPending,
) {
  const requests = yield* api.access.listRequests().pipe(Effect.option);
  const filed = Option.flatMap(requests, (list) =>
    Arr.findFirst(list.requests, (request) => request.id === answered.requestId),
  );
  const expiresAt = Option.map(filed, (request) => DateTime.formatIso(request.expiresAt));
  if (yield* Settings.Json) {
    yield* Render.json({
      status: answered.status,
      requestId: answered.requestId,
      expiresAt: Option.getOrNull(expiresAt),
    });
  } else {
    yield* Console.error(
      `approval required: request ${answered.requestId}${Option.match(expiresAt, {
        onNone: () => "",
        onSome: (at) => ` (expires ${at})`,
      })}`,
    );
    yield* Console.error(
      `Waiting for the token owner's approval (alloco approval decide ${answered.requestId} allow_once). Once approved, retry with --approval ${answered.requestId}`,
    );
  }
  return yield* CliExit.make({ code: EXIT.approvalPending });
});

export interface Approved {
  readonly "x-alloco-approval"?: Ids.RequestId;
}

export const read = <A, E, R, R2>(
  request: (api: Client.V1) => Effect.Effect<A, E, R>,
  show: (answer: A) => Effect.Effect<void, never, R2>,
) =>
  Client.connect.pipe(
    Effect.flatMap((api) => call(request(api))),
    Effect.flatMap(show),
  );

/** Sends `request` over `api` with the approval `given`, ending in exit 6 when the node asks for one. */
export const sendOn = Effect.fn("Calls.sendOn")(function* <A, E, R>(
  api: Client.V1,
  given: Option.Option<Ids.RequestId>,
  request: (api: Client.V1, headers: Approved) => Effect.Effect<A | Errors.ApprovalPending, E, R>,
) {
  const headers: Approved = Option.match(given, {
    onNone: () => ({}),
    onSome: (requestId) => ({ "x-alloco-approval": requestId }),
  });
  const answered = yield* call(request(api, headers));
  if (isApproval(answered)) return yield* pending(api, answered);
  return answered;
});

const FINISHED: ReadonlySet<string> = new Set(["done", "failed", "cancelled", "needs_attention"]);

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

/**
 * Reads `operationId` until it ended or needs attention, retrying transient failures with capped
 * backoff; says once on stderr that it waits, so an interrupted wait leaves the operation's id.
 */
export const operationEnd = Effect.fn("Calls.operationEnd")(function* (
  api: Client.V1,
  operationId: Ids.OperationId,
) {
  const interval = yield* PollInterval;
  const patience = yield* PollPatience;
  const poll = call(
    api.operations.getOperation({ params: { operationId } }).pipe(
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
  );
  let { operation } = yield* poll;
  if (!FINISHED.has(operation.state) && !(yield* Settings.Json)) {
    yield* Console.error(`Waiting for operation ${operationId}…`);
  }
  while (!FINISHED.has(operation.state)) {
    yield* Effect.sleep(interval);
    ({ operation } = yield* poll);
  }
  return operation;
});

/** Exits as an operation that ended other than done says; returns a done one. */
export const ended = Effect.fn("Calls.ended")(function* (operation: Runtime.Operation) {
  const operationId = operation.id;
  if (operation.state === "done") return operation;
  const problem = operation.problem;
  if (problem !== null) {
    const wire = yield* Effect.orDie(encodeProblem(problem));
    return yield* refuseWith(
      fromProblem({ ...wire, status: problem.status, title: problem.title }),
    );
  }
  const how =
    operation.state === "needs_attention"
      ? `needs attention: alloco operation recover ${operationId} retry|abandon`
      : operation.state;
  return yield* refuseWith({
    code: EXIT.failed,
    wire: { title: `operation ${operation.state}`, detail: operation.error, operationId },
    lines: [
      `error: operation ${operationId} ${how}`,
      ...(operation.error === null ? [] : [`  detail: ${operation.error}`]),
    ],
  });
});

/**
 * Follows an operation the node accepted until it ends: done returns, a refusal exits as the same
 * request refused at once would have, any other end exits 1 saying how it ended.
 */
export const awaitOperation = (api: Client.V1, operationId: Ids.OperationId) =>
  Effect.flatMap(operationEnd(api, operationId), ended);

export const send = <A, E, R>(
  given: Option.Option<Ids.RequestId>,
  request: (api: Client.V1, headers: Approved) => Effect.Effect<A | Errors.ApprovalPending, E, R>,
) => Effect.flatMap(Client.connect, (api) => sendOn(api, given, request));

/**
 * Sends `request` based on the revision given, or on the one `read` finds right before; refused as
 * stale, it exits 5 and is never retried.
 */
export const revise = <A, E, R, E2, R2>(
  given: Option.Option<Ids.RequestId>,
  revision: Option.Option<number>,
  read: (api: Client.V1) => Effect.Effect<number, E2, R2>,
  request: (
    api: Client.V1,
    headers: Approved,
    revision: number,
  ) => Effect.Effect<A | Errors.ApprovalPending, E, R>,
) =>
  send(given, (api, headers) =>
    Effect.flatMap(
      Option.match(revision, { onNone: () => read(api), onSome: Effect.succeed }),
      (based) => request(api, headers, based),
    ),
  );
