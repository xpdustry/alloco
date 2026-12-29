import {
  type Access,
  ClientProblems,
  MissingRights,
  OperationWaits,
  Refusals,
  Runtime,
} from "@alloco/contract";
import * as Arr from "effect/Array";
import { Command } from "effect/cli";
import * as Context from "effect/Context";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";

import * as Client from "./ApiClient.ts";
import { CliExit, EXIT, type ExitCode, isCliExit, ofStatus } from "./CliErrors.ts";
import * as Render from "./CliRender.ts";
import * as Settings from "./CliSettings.ts";
import * as Credentials from "./CredentialStore.ts";

type Wire = Readonly<Record<string, unknown>>;

export interface Refusal {
  readonly code: ExitCode;
  /** What `--json` prints under `error`. */
  readonly wire: Wire;
  readonly lines: ReadonlyArray<string>;
}

const say = Effect.fn("Calls.say")(function* ({ wire, lines }: Refusal) {
  if (yield* Settings.Json) return yield* Render.json({ error: wire });
  yield* Effect.forEach(lines, Render.err, { concurrency: 1, discard: true });
});

export const refuse = (refusal: Refusal) =>
  Effect.andThen(say(refusal), CliExit.make({ code: refusal.code }));

const failure = (title: string, detail: string, code: ExitCode = EXIT.failed): Refusal => ({
  code,
  wire: { title, detail },
  lines: [`error: ${title}: ${detail.replace(/\s*\n\s*/gu, " ")}`],
});

const listLines = (label: string, values: unknown) =>
  Array.isArray(values)
    ? Arr.map(values, (value) => `  ${label}: ${Render.human(value).join(", ")}`)
    : [];

/** The rights a refusal names, and the link its token's owner opens to add them. */
export const missingLines = Effect.fn("Calls.missingLines")(function* ({
  missing,
  extendUrl,
}: {
  readonly missing: ReadonlyArray<Access.MissingRight>;
  readonly extendUrl: string | null;
}) {
  const { server } = yield* Credentials.resolve;
  return [
    ...Arr.map(missing, (right) => `  missing: ${MissingRights.spell(right)}`),
    ...(extendUrl === null
      ? []
      : [
          "  the token's owner can add it at:",
          ClientProblems.absoluteLink(extendUrl, server.origin),
        ]),
  ];
});

const NAMED = ["detail", "code", "id", "service", "retryAfterSeconds"] as const;

const ofProblem = Effect.fn("Calls.ofProblem")(function* (
  problem: Wire,
  status: number,
  title: string,
) {
  const connection = yield* Credentials.resolve;
  const missing = yield* missingLines({
    missing: ClientProblems.missingOf(problem),
    extendUrl: Option.getOrNull(Option.liftPredicate(Predicate.isString)(problem["extendUrl"])),
  });
  const refusal: Refusal = {
    code: ofStatus(status),
    wire: problem,
    lines: [
      `error: ${title} (${status})`,
      ...Arr.flatMap(NAMED, (key) =>
        Predicate.isNullish(problem[key])
          ? []
          : Arr.map(Render.human({ [key]: problem[key] }), (line) => `  ${line}`),
      ),
      ...listLines("wrong", problem["errors"]),
      ...listLines("held by", problem["locks"]),
      ...missing,
      ...(status === 401
        ? Arr.map(
            Option.toArray(Credentials.elsewhereNote(connection)),
            (note) => `  note: ${note}`,
          )
        : []),
    ],
  };
  return refusal;
});

const refusalOf = Effect.fn("Calls.refusalOf")(function* (error: unknown) {
  const refused = yield* Refusals.read(error);
  switch (refused._tag) {
    case "problem":
      return yield* ofProblem(refused.problem, refused.status, refused.title);
    case "status":
      return {
        ...failure(`node returned HTTP ${refused.status}`, refused.methodAndUrl),
        code: ofStatus(refused.status),
      };
    case "unanswered":
      return failure(
        "the node did not answer, so the change may have been made",
        refused.message,
        EXIT.waitTimedOut,
      );
    case "unreachable":
      return failure("cannot reach node", refused.message);
    case "unreadable":
      return failure("unreadable response from node", refused.message);
  }
});

/** What the node accepted and this command waits for: IDs to name, and how to look at it later. */
interface Accepted {
  readonly handles: Wire;
  readonly followUp: string;
}

const Waiting = Context.Reference<Ref.Ref<Option.Option<Accepted>>>("alloco/cli/Waiting", {
  defaultValue: () => Ref.makeUnsafe(Option.none()),
});

const Afterwards = Context.Reference<Ref.Ref<Effect.Effect<void>>>("alloco/cli/Afterwards", {
  defaultValue: () => Ref.makeUnsafe(Effect.void),
});

const AFTERWARDS_LIMIT = "2 seconds";

/** Runs `work` once the command succeeded, outside `--timeout`: how it ends changes nothing. */
export const afterwards = <E>(work: Effect.Effect<void, E>) =>
  Effect.flatMap(
    Afterwards,
    Ref.set(work.pipe(Effect.timeout(AFTERWARDS_LIMIT), Effect.ignoreCause)),
  );

/** From here on, a command that breaks off says that `handles` go on without it. */
export const accept = Effect.fn("Calls.accept")(function* (handles: Wire, followUp: string) {
  const waiting = yield* Waiting;
  yield* Ref.set(waiting, Option.some({ handles, followUp }));
  if (yield* Render.InteractiveErr) {
    yield* Render.err(
      `Waiting (${Render.human({ handles }).join(", ")}); Ctrl-C stops only the wait.`,
    );
  }
});

export const settled = Effect.flatMap(Waiting, Ref.set(Option.none<Accepted>()));

const brokenOff = (reason: string, accepted: Option.Option<Accepted>): Refusal => {
  if (Option.isNone(accepted)) {
    return failure("stopped before the node answered", reason, EXIT.waitTimedOut);
  }
  const { handles, followUp } = accepted.value;
  return {
    code: EXIT.waitTimedOut,
    wire: { title: "accepted, end unknown", reason, ...handles },
    lines: [
      `error: the node accepted the change but the outcome is unknown: ${reason}`,
      ...Arr.map(Object.entries(handles), ([name, id]) => `  ${name}: ${String(id)}`),
      `  ${followUp}`,
    ],
  };
};

const breakOff = (reason: string) =>
  Waiting.pipe(
    Effect.flatMap(Ref.get),
    Effect.map((accepted) => brokenOff(reason, accepted)),
  );

/** Says why `work` failed and exits: once the node accepted a change, that its end is unknown. */
const refusing = <A, E, R>(work: Effect.Effect<A, E, R>) =>
  Effect.catchIf(
    work,
    (error) => !isCliExit(error),
    Effect.fnUntraced(function* (error) {
      const refusal = yield* refusalOf(error);
      const accepted = yield* Effect.flatMap(Waiting, Ref.get);
      return yield* refuse(
        Option.isSome(accepted) ? brokenOff(refusal.lines[0] ?? "", accepted) : refusal,
      );
    }),
  );

/** Bounds a whole command by `--timeout` and says why it failed, or what it leaves behind. */
export const reported = Effect.fn("Calls.reported")(function* <A, E, R>(
  work: Effect.Effect<A, E, R>,
) {
  const waiting = yield* Ref.make(Option.none<Accepted>());
  const after = yield* Ref.make<Effect.Effect<void>>(Effect.void);
  const limit = yield* Settings.Timeout;
  const refused = refusing(work);
  const bounded = Option.isNone(limit)
    ? refused
    : Effect.timeoutOrElse(refused, {
        duration: limit.value,
        orElse: () => Effect.flatMap(breakOff("--timeout passed"), refuse),
      });
  const done = yield* bounded.pipe(
    Effect.onInterrupt(() =>
      Effect.flatMap(Ref.get(waiting), (accepted) =>
        Option.isSome(accepted) ? say(brokenOff("interrupted", accepted)) : Effect.void,
      ),
    ),
    Effect.provideService(Waiting, waiting),
    Effect.provideService(Afterwards, after),
  );
  yield* Effect.flatten(Ref.get(after));
  return done;
});

export const command = <const Name extends string, const C extends Command.Command.Config, E, R>(
  name: Name,
  description: string,
  config: C,
  handler: (input: Command.Command.Config.Infer<C>) => Effect.Effect<void, E, R>,
) =>
  Command.make(name, config, (input) => reported(handler(input))).pipe(
    Command.withDescription(description),
  );

export const group = <
  const Name extends string,
  const Commands extends ReadonlyArray<Command.Command.Any>,
>(
  name: Name,
  description: string,
  commands: Commands,
) =>
  Command.make(name).pipe(Command.withDescription(description), Command.withSubcommands(commands));

/** How long a command waiting on the node sleeps between reads. */
export const PollInterval = Context.Reference<Duration.Input>("alloco/cli/PollInterval", {
  defaultValue: () => "1 second",
});

/** How long a read keeps retrying through node restarts and network blips. */
export const PollPatience = Context.Reference<Duration.Input>("alloco/cli/PollPatience", {
  defaultValue: () => "1 minute",
});

/** Reads again and again until `isSettled`, through node restarts and network blips. */
export const until = Effect.fn("Calls.until")(function* <A, E, R>(
  read: Effect.Effect<A, E, R>,
  isSettled: (seen: A) => boolean,
) {
  const interval = yield* PollInterval;
  const patience = yield* PollPatience;
  // Untraced: a wait can last for hours, and each read would add to one endless trace.
  const patient = ClientProblems.patiently(read, interval, patience).pipe(
    Effect.withTracerEnabled(false),
  );
  let seen = yield* patient;
  while (!isSettled(seen)) {
    yield* Effect.sleep(interval);
    seen = yield* patient;
  }
  return seen;
});

const encodeOperation = Schema.encodeEffect(Runtime.Operation);

/** Which ends of an operation are a success: a command that asked it to stop takes any. */
export type Until = "done" | "stopped";

const ended = Effect.fn("Calls.ended")(function* (
  operation: Runtime.Operation,
  until: Until,
  handles: Wire,
) {
  const wire = yield* Effect.orDie(encodeOperation(operation));
  const stuck = operation.state === "needs_attention";
  if (operation.state === "done" || (until === "stopped" && !stuck)) return wire;
  const { problem } = operation;
  const refusal: Refusal =
    problem === null
      ? {
          code: EXIT.operationFailed,
          wire: { title: `operation ${operation.state}`, detail: operation.error },
          lines: [
            `error: operation ${operation.id} ${operation.state}`,
            ...Arr.map((operation.error ?? "").split("\n"), (line) => `  ${line}`),
          ],
        }
      : yield* ofProblem(
          { ...wire.problem, status: problem.status, title: problem.title },
          problem.status,
          problem.title,
        );
  const recovery = stuck ? (operation.machine?.recovery ?? []) : [];
  return yield* refuse({
    code: refusal.code,
    wire: { ...refusal.wire, ...handles, ...(stuck ? { recovery } : {}) },
    lines: [
      ...refusal.lines,
      ...Arr.map(Object.entries(handles), ([name, id]) => `  ${name}: ${String(id)}`),
      ...Arr.map(
        recovery,
        (choice) => `  next: alloco operation recover ${operation.id} ${choice}`,
      ),
    ],
  });
});

const handlesOf = (answer: unknown): Wire => {
  const unitId = Render.at(answer, "unitId") ?? Render.at(answer, "unit.id");
  const buildId = Render.at(answer, "buildId");
  return {
    ...(unitId === undefined ? {} : { unitId }),
    ...(Predicate.isNullish(buildId) ? {} : { buildId }),
  };
};

/**
 * Waits for the operation `answer` names, and returns it as it ended; `null` when it names none,
 * or with `--no-wait`.
 */
export const followed = Effect.fn("Calls.followed")(function* (
  answer: unknown,
  until_: Until = "done",
  extra: Wire = {},
) {
  const named = OperationWaits.operationNamed(answer);
  const over = Predicate.isString(Render.at(answer, "finishedAt"));
  if (Option.isNone(named) || over || (yield* Settings.NoWait)) return null;
  const operationId = named.value;
  const handles = { operationId, ...handlesOf(answer), ...extra };
  const api = yield* Client.connect;
  yield* accept(handles, `follow it with: alloco operation wait ${operationId}`);
  const { operation } = yield* until(
    api.operations.getOperation({ params: { operationId } }),
    (seen) => OperationWaits.FINISHED.has(seen.operation.state),
  );
  yield* settled;
  return yield* ended(operation, until_, handles);
});

/** Prints an answer, and beside it the operation it started as it ended. */
export const show = Effect.fn("Calls.show")(function* (
  answer: unknown,
  operation: { readonly kind: string } | null,
  lines: ReadonlyArray<Render.Line> = Render.human(answer),
) {
  if (yield* Settings.Json)
    return yield* Render.json({ ...(Render.isRow(answer) ? answer : { answer }), operation });
  yield* Render.outAll(lines);
  if (operation !== null) yield* Render.out(`${operation.kind}: done`);
});

/** Prints what a command did, or under `--json` the wire's own `answer`. */
export const print = Effect.fn("Calls.print")(function* (
  answer: unknown,
  lines: ReadonlyArray<Render.Line> = Render.human(answer),
) {
  yield* (yield* Settings.Json) ? Render.json(answer) : Render.outAll(lines);
});
