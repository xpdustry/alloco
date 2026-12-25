/**
 * A build's arguments: plain ones become `--build-arg`s, secret ones BuildKit secrets sealed in
 * `secret_version` and opened only for the builder that reads them.
 */
import { Builds as Wire, type Ids } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Str from "effect/String";

import type { Secrets } from "#store/Secrets.ts";
import { Invalid } from "#store/StoreErrors.ts";
import { WriteSql } from "#store/WriteSql.ts";

import type * as BuildRows from "./BuildRows.ts";

/** One argument as a build is about to store it. */
export type Pending =
  | { readonly name: string; readonly plain: string }
  | { readonly name: string; readonly secret: Redacted.Redacted<string> }
  | { readonly name: string; readonly sealed: Ids.SecretVersionId };

/** One argument as the builder takes it. */
export type Opened =
  | { readonly name: string; readonly plain: string }
  | {
      readonly name: string;
      readonly secret: Redacted.Redacted<string>;
      readonly version: Ids.SecretVersionId;
    };

const fromRow = (row: BuildRows.ArgRow): Pending =>
  row.secret_version_id === null
    ? { name: row.name, plain: row.value ?? "" }
    : { name: row.name, sealed: row.secret_version_id };

const fromInput = (name: string, input: Wire.BuildArgInput): Pending =>
  input.secret === true
    ? { name, secret: Redacted.make(input.value) }
    : { name, plain: input.value };

/** `inherited` with `given` replacing or (`null`) dropping arguments by name, sorted by name. */
export const merge = (
  inherited: ReadonlyArray<BuildRows.ArgRow>,
  given: Wire.BuildArgInputs | undefined,
): ReadonlyArray<Pending> => {
  const byName = new Map<string, Pending>(Arr.map(inherited, (row) => [row.name, fromRow(row)]));
  for (const [name, input] of Object.entries(given ?? {})) {
    if (input === null) byName.delete(name);
    else byName.set(name, fromInput(name, input));
  }
  return Arr.sort([...byName.values()], (a: Pending, b: Pending) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  );
};

export const checked = (args: ReadonlyArray<Pending>) =>
  args.length <= Wire.MAX_BUILD_ARGS
    ? Effect.succeed(args)
    : Invalid.make({
        code: "invalid_build_args",
        detail: `A build takes at most ${Wire.MAX_BUILD_ARGS} arguments; this one would have ${args.length}.`,
      });

/** Stores `args` on `build` inside the caller's write, sealing new secret values to `org`. */
export const insert = Effect.fn("BuildArgs.insert")(function* (
  secrets: Secrets["Service"],
  org: Ids.OrgId,
  build: Ids.BuildId,
  args: ReadonlyArray<Pending>,
) {
  const sql = yield* WriteSql;
  for (const arg of args) {
    const sealed =
      "plain" in arg
        ? null
        : "sealed" in arg
          ? arg.sealed
          : yield* secrets.createVersion({
              scope: `org:${org}`,
              keyName: `build-arg:${build}:${arg.name}`,
              plaintext: arg.secret,
            });
    yield* sql`
      INSERT INTO build_arg (build_id, name, value, secret_version_id)
      VALUES (${build}, ${arg.name}, ${"plain" in arg ? arg.plain : null}, ${sealed})
    `;
  }
});

/**
 * Every value a log could leak of `args`' secrets: each whole, and each non-empty line of a
 * multi-line one, however short, since BuildKit prefixes every line it prints. A one-character
 * line masks that character all through the log: the price of the secret the user chose.
 */
export const redactions = (args: ReadonlyArray<Opened>): ReadonlyArray<Redacted.Redacted<string>> =>
  Arr.flatMap(args, (arg): ReadonlyArray<Redacted.Redacted<string>> => {
    if (!("secret" in arg)) return [];
    const value = Redacted.value(arg.secret);
    const lines = value.includes("\n")
      ? Arr.filter(Arr.map(value.split("\n"), Str.trim), Str.isNonEmpty)
      : [];
    return [arg.secret, ...Arr.map(lines, (line) => Redacted.make(line))];
  });
