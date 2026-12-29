/**
 * Exit codes of every `alloco` command:
 *
 * | code  | meaning                                                                   |
 * | ----- | ------------------------------------------------------------------------- |
 * | `0`   | success                                                                   |
 * | `1`   | node or connection failure (5xx, unreachable, bad response)               |
 * | `2`   | usage error or rejected input                                             |
 * | `3`   | unauthenticated or forbidden                                              |
 * | `4`   | not found or hidden                                                       |
 * | `5`   | state conflict: stale revision, busy, or budget                           |
 * | `7`   | what was waited on failed                                                 |
 * | `8`   | stopped waiting before the end was known; what was waited on keeps going  |
 * | `130` | interrupted; what was waited on keeps going                               |
 */
import { VERSION } from "@alloco/contract";
import * as Arr from "effect/Array";
import { CliError, CliOutput, Command } from "effect/cli";
import * as Effect from "effect/Effect";
import * as Logger from "effect/Logger";
import * as Predicate from "effect/Predicate";
import * as Runtime from "effect/Runtime";
import * as Schema from "effect/Schema";

import * as Render from "./CliRender.ts";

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

export const isCliExit = Schema.is(CliExit);

/** Prints each of `lines` on stderr and exits with `code`. */
export const stop = (code: ExitCode, lines: string | ReadonlyArray<string>) =>
  Effect.forEach(Arr.ensure(lines), Render.err, { concurrency: 1, discard: true }).pipe(
    Effect.andThen(CliExit.make({ code })),
  );

export const usage = (message: string) => stop(EXIT.invalid, `error: ${message}`);

const BY_STATUS: Readonly<Record<number, ExitCode>> = {
  401: EXIT.denied,
  403: EXIT.denied,
  404: EXIT.notFound,
  409: EXIT.conflict,
};

export const ofStatus = (status: number): ExitCode =>
  BY_STATUS[status] ?? (status >= 400 && status < 500 ? EXIT.invalid : EXIT.failed);

const meant = (suggestions: ReadonlyArray<string>) =>
  suggestions.length === 0 ? "" : `; did you mean ${Arr.join(suggestions, " or ")}?`;

/** What is wrong with the command line, without repeating a typed value: it may be a secret. */
const describe = (error: CliError.NonShowHelpErrors) => {
  switch (error._tag) {
    case "UnrecognizedOption":
      return `unknown flag${meant(error.suggestions)}`;
    case "MissingOption":
      return `missing --${error.option}`;
    case "MissingArgument":
      return `missing <${error.argument}>`;
    case "UnexpectedArgument":
      return "too many arguments";
    case "InvalidValue":
      return `invalid ${error.kind === "flag" ? "--" : ""}${error.option}`;
    case "UnknownSubcommand":
      return `unknown command${meant(error.suggestions)}`;
    case "DuplicateOption":
    case "UserError":
    case "ValidationError":
      return error.message;
  }
};

const presenter: CliOutput.Presenter = {
  present: (event) =>
    event._tag === "InvalidInvocation"
      ? Effect.forEach(
          [
            ...Arr.dedupe(Arr.map(event.errors, (error) => `error: ${describe(error)}`)),
            `usage: ${event.helpDoc.usage}`,
            `help:  ${Arr.join(event.commandPath, " ")} --help`,
          ],
          Render.err,
          { concurrency: 1, discard: true },
        )
      : CliOutput.defaultPresenter.present(event),
};

const messageOf = (error: unknown) =>
  Predicate.hasProperty(error, "message") ? String(error.message) : String(error);

/** Runs `command` over `argv`. Failures go to stderr, so stdout stays clean for MCP and `--json`. */
export const run = <Name extends string, Input, ContextInput, E, R>(
  command: Command.Command<Name, Input, ContextInput, E, R>,
  argv: ReadonlyArray<string>,
) =>
  Command.runWith(command, { version: VERSION })(argv).pipe(
    Effect.catchIf(CliError.isCliError, () => CliExit.make({ code: EXIT.invalid })),
    Effect.catchIf(
      (error): error is Exclude<typeof error, CliExit> => !isCliExit(error),
      (error) => stop(EXIT.failed, `error: ${messageOf(error)}`),
    ),
    Effect.provideService(Logger.LogToStderr, true),
    Effect.provideService(CliOutput.Presenter, presenter),
  );
