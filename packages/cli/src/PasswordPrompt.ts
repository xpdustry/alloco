import * as Arr from "effect/Array";
import type * as Cause from "effect/Cause";
import { Prompt } from "effect/cli";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Terminal from "effect/Terminal";

import { usage } from "./CliErrors.ts";
import * as Render from "./CliRender.ts";
import * as Input from "./FileInput.ts";

/** Asks on stderr for one line, or fails with `instead` when no one is at a terminal to answer. */
export const promptPassword = Effect.fn("PasswordPrompt.promptPassword")(function* (
  message: string,
  instead: string,
) {
  if (!(yield* Render.InteractiveIn) || !(yield* Render.InteractiveErr)) {
    return yield* usage(instead);
  }
  // Keep the prompt out of redirected output and JSON responses.
  const terminal = yield* Terminal.Terminal;
  let keys: Queue.Dequeue<Terminal.UserInput, Cause.Done> | undefined;
  const typed = yield* Prompt.Hidden({ message }).pipe(
    Effect.provideService(Terminal.Terminal, {
      ...terminal,
      readInput: Effect.tap(terminal.readInput, (queue) =>
        Effect.sync(() => {
          keys = queue;
        }),
      ),
      columns: Effect.sync(() => process.stderr.columns ?? 80),
      display: (text) =>
        Effect.sync(() => {
          process.stderr.write(text);
        }),
    }),
    Effect.catch(() => Effect.interrupt),
  );
  const rest = keys === undefined ? [] : yield* Queue.clear(keys);
  if (Arr.some(rest, ({ key }) => key.name !== "enter" && key.name !== "return")) {
    return yield* usage("a password is one line, and what was pasted has more than one line");
  }
  return typed;
});

const WITHOUT_TERMINAL = "pass --password-file (- for stdin) or --password-env without a terminal";

/** A password to set, asked for twice: a slip nobody saw would lock its owner out. */
export const newPassword = Effect.gen(function* () {
  const first = yield* promptPassword("New password", WITHOUT_TERMINAL);
  const second = yield* promptPassword("New password again", WITHOUT_TERMINAL);
  if (Redacted.value(first) !== Redacted.value(second)) {
    return yield* usage("the two passwords differ");
  }
  return first;
});

export const ownPassword = promptPassword("Your account password", WITHOUT_TERMINAL);

export const givenOr = <E, R>(
  source: Input.SecretSource,
  ask: Effect.Effect<Redacted.Redacted<string>, E, R>,
) =>
  Effect.flatMap(Input.secret("password", source), (given) =>
    Option.isSome(given) ? Effect.succeed(given.value) : ask,
  );
