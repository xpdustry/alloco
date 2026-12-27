/**
 * Standard CLI exit codes for `alloco` commands:
 *
 * | code | meaning                                                       |
 * | ---- | ------------------------------------------------------------- |
 * | `0`  | success                                                       |
 * | `1`  | node or connection failure (5xx, unreachable, bad response)   |
 * | `2`  | usage error or rejected input (`400`, `422`)                  |
 * | `3`  | unauthenticated or forbidden (`401`, `403`)                   |
 * | `4`  | not found or hidden (`404`)                                   |
 * | `5`  | state conflict: stale revision, busy, or budget (`409`)       |
 * | `7`  | what was waited on failed: an operation, a start or a stop    |
 * | `8`  | stopped waiting before the end was known (`--timeout`, lost   |
 * |      | the node, a refused read); what was waited on keeps going     |
 * | `130`| interrupted; what was waited on keeps going                   |
 *
 * An operation refused with a problem exits as that problem's status would.
 */
import { VERSION } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Cause from "effect/Cause";
import { CliError, CliOutput, Command } from "effect/cli";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Logger from "effect/Logger";
import * as Predicate from "effect/Predicate";
import * as Runtime from "effect/Runtime";
import * as Schema from "effect/Schema";
import * as SchemaIssue from "effect/SchemaIssue";

import * as Render from "./CliRender.ts";
import * as Settings from "./CliSettings.ts";
import * as Usage from "./UsageHints.ts";

export const EXIT = {
  ok: 0,
  failed: 1,
  invalid: 2,
  denied: 3,
  notFound: 4,
  conflict: 5,
  operationFailed: 7,
  waitTimedOut: 8,
} as const;

export type ExitCode = (typeof EXIT)[keyof typeof EXIT];

export class CliExit extends Schema.TaggedError<CliExit>()("CliExit", { code: Schema.Int }) {
  override get [Runtime.errorExitCode]() {
    return this.code;
  }

  override readonly [Runtime.errorReported] = false;
}

/**
 * Prints `message` on stderr and exits with `code`. Each of its lines is one alloco wrote, kept as a
 * line break; whatever a line quotes stays escaped within it, so no name can start a line of its own.
 */
export const stop = (code: ExitCode, message: string | ReadonlyArray<string>) =>
  Effect.forEach(Predicate.isString(message) ? [message] : message, Render.err, {
    concurrency: 1,
    discard: true,
  }).pipe(Effect.andThen(CliExit.make({ code })));

export const usage = (message: string) => stop(EXIT.invalid, `error: ${message}`);

const formatIssues = SchemaIssue.makeFormatterStandardSchemaV1();

/** A path as Effect writes one, `["edits"][0]`; `Render.err` escapes what a key could steer. */
export const pathOf = (path: ReadonlyArray<PropertyKey | { readonly key: PropertyKey }>) =>
  Arr.join(
    Arr.map(path, (segment) => {
      const key = Predicate.isObject(segment) ? segment.key : segment;
      return Predicate.isNumber(key) ? `[${key}]` : `["${String(key)}"]`;
    }),
    "",
  );

/** Refuses input `subject` names, with each thing its schema found wrong and where, on lines of their own. */
export const invalidInput = (subject: string, error: Schema.SchemaError) =>
  stop(
    EXIT.invalid,
    Arr.flatMap(formatIssues(error.issue).issues, ({ message, path }, index) => [
      index === 0 ? `error: ${subject}: ${message}` : `error: ${message}`,
      ...(path === undefined || path.length === 0 ? [] : [`  at ${pathOf(path)}`]),
    ]),
  );

const BY_STATUS: Readonly<Record<number, ExitCode>> = {
  400: EXIT.invalid,
  401: EXIT.denied,
  403: EXIT.denied,
  404: EXIT.notFound,
  409: EXIT.conflict,
  413: EXIT.invalid,
  415: EXIT.invalid,
  421: EXIT.invalid,
  422: EXIT.invalid,
};

/**
 * Whether the command running is one Ctrl-C ends as it should, as `unit forward`'s: `teardown`
 * then exits 0, where an interrupted wait exits 130.
 */
export const interrupt = { ends: false };

export const endsOnInterrupt = Effect.sync(() => {
  interrupt.ends = true;
});

export const teardown: Runtime.Teardown = (exit, onExit) =>
  interrupt.ends && Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)
    ? onExit(EXIT.ok)
    : Runtime.defaultTeardown(exit, onExit);

export const ofStatus = (status: number): ExitCode =>
  BY_STATUS[status] ?? (status >= 200 && status < 300 ? EXIT.ok : EXIT.failed);

const isCliExit = Schema.is(CliExit);

const describeFailure = (error: unknown) =>
  Predicate.hasProperty(error, "message") &&
  Predicate.isString(error.message) &&
  error.message !== ""
    ? error.message
    : String(error);

/** The command that `error` tells a person to run, to copy from a line of its own. */
const commandOf = (error: unknown) =>
  Predicate.hasProperty(error, "command") && Predicate.isString(error.command)
    ? ["", `  ${error.command}`]
    : [];

/** Runs `command` over `argv`, normalizing unexpected failures onto stderr so stdout stays clean for MCP and `--json`. */
export const run = <Name extends string, Input, ContextInput, E, R>(
  command: Command.Command<Name, Input, ContextInput, E, R>,
  argv: ReadonlyArray<string>,
) =>
  Command.runWith(command, { version: VERSION })(argv).pipe(
    Effect.catchIf(CliError.isCliError, () => CliExit.make({ code: EXIT.invalid })),
    Effect.catchIf(
      (error): error is Exclude<typeof error, CliExit> => !isCliExit(error),
      (error) => stop(EXIT.failed, [`error: ${describeFailure(error)}`, ...commandOf(error)]),
    ),
    Effect.provideService(Logger.LogToStderr, true),
    Effect.provideService(Settings.Resolved, {}),
    Effect.provideService(CliOutput.Presenter, Usage.presenter(argv)),
  );
