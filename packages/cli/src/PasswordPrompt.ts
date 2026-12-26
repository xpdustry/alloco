import { Prompt } from "effect/cli";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Terminal from "effect/Terminal";

import { usage } from "./CliErrors.ts";
import * as Render from "./CliRender.ts";
import * as Input from "./FileInput.ts";

/** Asks on stderr, or fails with `instead` when no one is at a terminal to answer. */
export const promptPassword = Effect.fn("PasswordPrompt.promptPassword")(function* (
  message: string,
  instead: string,
) {
  if (!(yield* Render.InteractiveIn) || !(yield* Render.InteractiveErr)) {
    return yield* usage(instead);
  }
  // Keep the prompt out of redirected output and JSON responses.
  const terminal = yield* Terminal.Terminal;
  return yield* Prompt.Hidden({ message }).pipe(
    Effect.provideService(Terminal.Terminal, {
      ...terminal,
      columns: Effect.sync(() => process.stderr.columns ?? 80),
      display: (text) =>
        Effect.sync(() => {
          process.stderr.write(text);
        }),
    }),
    Effect.catch(() => Effect.interrupt),
  );
});

/** The password `--password-file` or `--password-env` names, or what a person types when asked. */
export const givenOrPrompted = Effect.fn("PasswordPrompt.givenOrPrompted")(function* (
  message: string,
  source: Input.SecretSource,
) {
  const given = yield* Input.secret("password", source);
  if (Option.isSome(given)) return given.value;
  return yield* promptPassword(
    message,
    "pass --password-file (- for stdin) or --password-env without a terminal",
  );
});
