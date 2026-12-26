import { Argument, CliError, Command, Flag } from "effect/cli";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Str from "effect/String";

import type { RecipeTestArgs } from "./Runner.ts";

// Names as recipes and servers take them (`Catalog.VariableKey`).
const SET = /^(?<key>[A-Za-z_][A-Za-z0-9_]{0,127})(?:=(?<value>.*))?$/su;

const invalid = (message: string) => CliError.ValidationError.make({ message });

const setsOf = Effect.fnUntraced(function* (pairs: ReadonlyArray<string>) {
  const sets: Record<string, string> = {};
  const typed: Array<string> = [];
  for (const pair of pairs) {
    const groups = SET.exec(pair)?.groups;
    const key = groups?.["key"];
    if (key === undefined)
      return yield* invalid("invalid --set: expected KEY=VALUE, or KEY to read $KEY");
    if (sets[key] !== undefined) return yield* invalid("--set: a key is given twice");
    const value = groups?.["value"];
    if (value !== undefined) typed.push(key);
    sets[key] =
      value ??
      (yield* Config.String(key).pipe(
        Effect.catch(() => invalid("--set: that environment variable is not set or empty")),
      ));
  }
  return { sets, typed };
});

const valued = (name: string, metavar: string, description: string) =>
  Flag.String(name).pipe(
    Flag.withMetavar(metavar),
    Flag.withDescription(description),
    Flag.filter(Str.isNonEmpty, () => "Expected a non-empty value"),
  );

const toggle = (name: string, description: string) =>
  Flag.Boolean(name).pipe(Flag.withDescription(description), Flag.withDefault(false));

const pinned = (name: string) => Config.NonEmptyString(name);

const flags = {
  recipePath: Argument.String("recipe.yaml").pipe(Argument.withDescription("Path to recipe YAML")),
  sets: Flag.String("set").pipe(
    Flag.withMetavar("KEY[=VALUE]"),
    Flag.withDescription(
      "Install variable override (repeatable). KEY alone reads $KEY, the only way to give a secret",
    ),
    Flag.atLeast(0),
    Flag.mapEffect(setsOf),
  ),
  start: toggle("start", "Start the server under full hardening and wait for readiness"),
  out: valued("out", "DIR", "Export finished volumes as DIR/<volume>.tar").pipe(Flag.optional),
  keep: toggle("keep", "Keep created volumes after exit"),
  image: valued(
    "image",
    "IMG",
    "Pinned alloco image used for install steps (or ALLOCO_IMAGE)",
  ).pipe(Flag.withFallbackConfig(pinned("ALLOCO_IMAGE"))),
  socket: valued(
    "socket",
    "PATH",
    "containerd's socket (or ALLOCO_CONTAINERD_SOCKET; default: /run/containerd/containerd.sock)",
  ).pipe(Flag.optional),
};

const argsOf = (parsed: Command.Command.Config.Infer<typeof flags>): RecipeTestArgs => ({
  recipePath: parsed.recipePath,
  ...parsed.sets,
  start: parsed.start,
  out: Option.getOrUndefined(parsed.out),
  keep: parsed.keep,
  image: parsed.image,
  socket: Option.getOrUndefined(parsed.socket),
});

export const testCommand = <E, R>(test: (args: RecipeTestArgs) => Effect.Effect<void, E, R>) =>
  Command.make("test", flags, (parsed) => test(argsOf(parsed))).pipe(
    Command.withDescription(
      "Run a recipe's install steps on throwaway volumes, as root on a host with containerd",
    ),
  );
