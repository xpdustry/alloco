/**
 * Print usage errors and suggested corrections on stderr. Derive suggestions from command
 * definitions. A misplaced argument can contain a secret, so never echo it. Only name unknown
 * flags that look like flags. Individual validators may quote public values such as `--cpu`.
 */
import { Ids } from "@alloco/contract";
import * as Arr from "effect/Array";
import { CliError, CliOutput, type HelpDoc } from "effect/cli";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as Render from "./CliRender.ts";

/** The flags that take an ID a person may have typed as an argument instead. */
const ID_FLAGS: ReadonlyArray<readonly [string, (given: unknown) => boolean]> = [
  ["org", Schema.is(Ids.OrgId)],
  ["project", Schema.is(Ids.ProjectId)],
  ["unit", Schema.is(Ids.UnitId)],
  ["volume", Schema.is(Ids.VolumeId)],
];

type Invalid = CliOutput.Presenter.InvalidInvocation;

interface Fix {
  readonly problem: string;
  /** What the corrected command adds to the command's words; none when alloco cannot tell. */
  readonly add?: ReadonlyArray<string>;
}

const flagsOf = (doc: HelpDoc.HelpDoc) => [
  ...doc.flags,
  ...(doc.inheritedFlags ?? []),
  ...(doc.globalFlags ?? []),
];

/** `UNIT` stays, `integer` becomes `INTEGER`, as a value to fill in. */
const placeholder = (type: string) => (/^[a-z]+$/u.test(type) ? type.toUpperCase() : type);

/** A flag as alloco spells its own: what else was taken for a flag is not repeated. */
const FLAG_LIKE = /^--[a-z][a-z-]*$/u;

const nameOf = (token: string) => token.replace(/^--?/u, "").split("=")[0] ?? "";

/**
 * The ID flag this command takes that a stray argument looks meant for, when no ID flag was given:
 * beside `--project`, a stray unit ID may as well be a mistake as a second place.
 */
const strayId = (argv: ReadonlyArray<string>, invalid: Invalid) => {
  const flags = new Set(Arr.map(flagsOf(invalid.helpDoc), (flag) => flag.name));
  const end = argv.indexOf("--");
  const own = end === -1 ? argv : argv.slice(0, end);
  const given = new Set(
    Arr.map(
      Arr.filter(own, (token) => token.startsWith("-")),
      nameOf,
    ),
  );
  if (ID_FLAGS.some(([flag]) => given.has(flag))) return undefined;
  return ID_FLAGS.find(([flag, is]) => flags.has(flag) && argv.some(is))?.[0];
};

/** Commands a release took away, by their words, with what does it now. Only these are repeated. */
const RETIRED: Readonly<Record<string, string>> = {
  "alloco unit run":
    "alloco unit run is gone: alloco unit runs UNIT lists the runs, alloco unit logs UNIT [RUN] prints one",
};

const meant = (suggestions: ReadonlyArray<string>) =>
  suggestions.length === 0 ? "" : ` (did you mean ${Arr.join(suggestions, " or ")}?)`;

/** Flags that went away, and what to do instead. */
const RETIRED_FLAGS: Readonly<Record<string, string>> = {
  wait: "--wait is gone: waiting is the default now (--no-wait returns once the node accepted the change)",
  token:
    "--token is gone: a secret never goes on the command line. Set ALLOCO_TOKEN, or store the token once with alloco auth login --token-file (- for stdin)",
  "password-stdin": "--password-stdin is gone: pass --password-file - instead",
};

/** What to pass instead of a secret's raw value, for a command that reads it as `Input.secretFlags` does. */
const secretFlagOf = (name: string, invalid: Invalid) => {
  const known = new Set(Arr.map(flagsOf(invalid.helpDoc), (flag) => flag.name));
  return known.has(`${name}-file`) && known.has(`${name}-env`)
    ? `--${name} takes no value: a secret never goes on the command line. Pass --${name}-file (- for stdin) or --${name}-env`
    : undefined;
};

const unknownFlag = (
  command: string,
  error: CliError.UnrecognizedOption,
  invalid: Invalid,
): Fix => {
  const name = nameOf(error.option);
  const instead = secretFlagOf(name, invalid) ?? RETIRED_FLAGS[name];
  if (instead !== undefined) return { problem: instead };
  if (!FLAG_LIKE.test(error.option)) {
    return { problem: `unknown flag for ${command} (a value that starts with - goes after --)` };
  }
  return (invalid.helpDoc.args ?? []).some((arg) => arg.name === name)
    ? { problem: `${command} takes the ${name} as an argument, not as ${error.option}`, add: [] }
    : { problem: `${command} has no flag ${error.option}${meant(error.suggestions)}` };
};

const fixOf = (
  error: CliError.NonShowHelpErrors,
  argv: ReadonlyArray<string>,
  invalid: Invalid,
): Fix => {
  const words = invalid.commandPath.length > 1 ? invalid.commandPath.slice(1) : invalid.commandPath;
  const command = Arr.join(words, " ");
  switch (error._tag) {
    case "UnrecognizedOption":
      return unknownFlag(command, error, invalid);
    case "MissingOption": {
      const flag = flagsOf(invalid.helpDoc).find((known) => known.name === error.option);
      const add = [`--${error.option}`, placeholder(flag?.type ?? error.option)];
      return strayId(argv, invalid) === error.option
        ? { problem: `pass the ${error.option} ID as --${error.option}, not as an argument`, add }
        : { problem: `missing --${error.option}`, add };
    }
    case "MissingArgument":
      return { problem: `missing <${error.argument}>`, add: [] };
    case "UnexpectedArgument": {
      const flag = strayId(argv, invalid);
      if (flag !== undefined) {
        return {
          problem: `pass the ${flag} ID as --${flag}, not as an argument`,
          add: [`--${flag}`, flag.toUpperCase()],
        };
      }
      const count = error.arguments.length;
      return { problem: count === 1 ? "one argument too many" : `${count} arguments too many` };
    }
    case "InvalidValue": {
      if (error.kind === "flag" && error.value === "") {
        return { problem: `--${error.option} needs a value (${error.expected})` };
      }
      // Effect's words for a pair without its `=` end with what was typed.
      const expected = error.expected.startsWith("Invalid key=value format")
        ? "expected KEY=VALUE"
        : error.expected;
      return {
        problem: `invalid ${error.kind === "flag" ? `--${error.option}` : `<${error.option}>`}: ${expected}`,
      };
    }
    case "UnknownSubcommand": {
      const parent = Arr.join(error.parent ?? invalid.commandPath, " ");
      const moved = RETIRED[`${parent} ${error.subcommand}`];
      return moved === undefined
        ? { problem: `unknown command for ${parent}${meant(error.suggestions)}` }
        : { problem: moved };
    }
    case "DuplicateOption":
    case "UserError":
    case "ValidationError":
      return { problem: error.message };
  }
};

/** The command as it should have been typed: its words, the arguments it needs and what was missing. */
const corrected = (invalid: Invalid, add: ReadonlyArray<string>) => {
  const needed = Arr.map(
    Arr.filter(invalid.helpDoc.args ?? [], (arg) => arg.required),
    (arg) => `<${arg.name}>`,
  );
  return Arr.join([...invalid.commandPath, ...needed, ...add], " ");
};

const present = (invalid: Invalid, argv: ReadonlyArray<string>) => {
  // One word taken for a cluster of short flags (`-SECRET`) is one problem, said once.
  const fixes = Arr.dedupeWith(
    Arr.map(invalid.errors, (error) => fixOf(error, argv, invalid)),
    (one: Fix, other: Fix) => one.problem === other.problem,
  );
  const add = fixes.length === 1 ? fixes[0]?.add : undefined;
  const lines = [
    `usage: ${invalid.helpDoc.usage}`,
    ...Arr.map(fixes, (fix) => `error: ${fix.problem}`),
    add === undefined
      ? `help:  ${Arr.join(invalid.commandPath, " ")} --help`
      : `try:   ${corrected(invalid, add)}`,
  ];
  return Effect.forEach(lines, Render.err, { concurrency: 1, discard: true });
};

/** Answers wrong use as {@link present} does; `--help`, `--version` and help with no error as before. */
export const presenter = (argv: ReadonlyArray<string>): CliOutput.Presenter => ({
  present: (event) =>
    event._tag === "InvalidInvocation"
      ? present(event, argv)
      : CliOutput.defaultPresenter.present(event),
});
