/** Passwords typed at a hidden prompt, on a scripted terminal. */
import * as BunServices from "@effect/platform-bun/BunServices";
import { assert, describe, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Terminal from "effect/Terminal";

import { InteractiveErr, InteractiveIn } from "./CliRender.ts";
import { newPassword, promptPassword } from "./PasswordPrompt.ts";
import { capturing, exitCode } from "./TestOutput.ts";

const keyOf = (char: string): Terminal.UserInput => ({
  input: Option.some(char),
  key: {
    name: char === "\r" ? "return" : char === "\n" ? "enter" : char,
    ctrl: false,
    meta: false,
    shift: false,
  },
});

/** Runs `prompt`, each time it reads keys handing it the next of `pastes` at once. */
const typing = Effect.fnUntraced(function* <E, R>(
  prompt: Effect.Effect<Redacted.Redacted<string>, E, R>,
  pastes: ReadonlyArray<string>,
) {
  const terminal = yield* Terminal.Terminal;
  const left = [...pastes];
  const printed = capturing();
  const exit = yield* prompt.pipe(
    Effect.provideService(Terminal.Terminal, {
      ...terminal,
      readInput: Effect.gen(function* () {
        const queue = yield* Queue.unbounded<Terminal.UserInput>();
        yield* Queue.offerAll(queue, Arr.map((left.shift() ?? "").split(""), keyOf));
        return queue;
      }),
    }),
    Effect.provideService(Console.Console, printed.console),
    Effect.provideService(InteractiveIn, true),
    Effect.provideService(InteractiveErr, true),
    Effect.exit,
  );
  const value = exit._tag === "Success" ? Redacted.value(exit.value) : null;
  return { value, code: exitCode(exit), err: printed.err.join("\n") };
});

describe("password prompts", () => {
  it.effect("ask for a new password twice, and refuse two that differ", () =>
    Effect.gen(function* () {
      const same = yield* typing(newPassword, ["correct horse\r", "correct horse\r"]);
      assert.strictEqual(same.value, "correct horse");
      const other = yield* typing(newPassword, ["correct horse\r", "correct hose\r"]);
      assert.isNull(other.value);
      assert.strictEqual(other.code, 2);
      assert.include(other.err, "the two passwords differ");
    }).pipe(Effect.provide(BunServices.layer)),
  );

  it.effect("refuse a paste of several lines, but take the line break that ends one", () =>
    Effect.gen(function* () {
      const prompt = promptPassword("Password", "no terminal");
      const pasted = yield* typing(prompt, ["first line\nsecond line\n"]);
      assert.isNull(pasted.value);
      assert.strictEqual(pasted.code, 2);
      assert.include(pasted.err, "more than one line");
      assert.notInclude(pasted.err, "first line");
      const one = yield* typing(prompt, ["one line\r\n"]);
      assert.strictEqual(one.value, "one line");
    }).pipe(Effect.provide(BunServices.layer)),
  );
});
