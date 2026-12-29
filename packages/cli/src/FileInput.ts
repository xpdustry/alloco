import * as ByteSize from "effect/ByteSize";
import { type Command, Flag } from "effect/cli";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";

import { EXIT, stop, usage } from "./CliErrors.ts";

/** What reading a file, stdin or a variable needs. */
export type Services = Command.Environment;

/** The path that names stdin wherever a command reads a local file. */
export const STDIN = "-";

/** The content of a local file, or of stdin for `-`, as it is read. */
const content = (from: string) =>
  Stream.unwrap(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const stdio = yield* Stdio.Stdio;
      return from === STDIN ? stdio.stdin : fs.stream(from);
    }),
  );

const unreadable = (from: string) => (error: { readonly message: string }) =>
  stop(EXIT.failed, `error: cannot read ${from === STDIN ? "stdin" : from}: ${error.message}`);

export const bytes = (from: string) =>
  Effect.catch(Stream.mkUint8Array(content(from)), unreadable(from));

export const text = (from: string) =>
  Effect.map(bytes(from), (read) => new TextDecoder().decode(read));

/** A JSON file as `schema` reads it. Keys the schema does not name are refused. */
export const json = Effect.fn("Input.json")(function* <A, I>(
  schema: Schema.Codec<A, I>,
  from: string,
) {
  const decode = Schema.decodeEffect(Schema.fromJsonString(schema));
  const read = yield* text(from);
  return yield* Effect.catchTags(decode(read, { onExcessProperty: "error" }), {
    SchemaError: (error) =>
      stop(EXIT.invalid, [`error: ${from} is not valid`, ...error.message.split("\n")]),
  });
});

/** Flags naming where a secret is: shell history and process listings keep the command line. */
export const secretFlags = (name: string, what: string) => ({
  file: Flag.String(`${name}-file`).pipe(
    Flag.withMetavar("FILE"),
    Flag.withDescription(`Read ${what} from FILE, or from stdin with -`),
    Flag.optional,
  ),
  env: Flag.String(`${name}-env`).pipe(
    Flag.withMetavar("NAME"),
    Flag.withDescription(`Read ${what} from the environment variable NAME`),
    Flag.optional,
  ),
});

export interface SecretSource {
  readonly file: Option.Option<string>;
  readonly env: Option.Option<string>;
}

const MAX_SECRET_SIZE = ByteSize.mebibytes(32);

/** The text of a file that holds secrets. A failure names `flag` alone: its value may be a secret. */
export const secretFile = Effect.fn("Input.secretFile")(function* (flag: string, from: string) {
  const bounded = Stream.limitBytes(content(from), MAX_SECRET_SIZE, () =>
    Stream.die("a file of secrets holds more than 32 MiB"),
  );
  const read = yield* Effect.catch(Stream.mkUint8Array(bounded), () =>
    usage(`--${flag}: cannot read that file`),
  );
  const value = new TextDecoder().decode(read).replace(/\r?\n$/u, "");
  return value === "" ? yield* usage(`--${flag}: that file is empty`) : value;
});

export const secretVariable = (flag: string, name: string) =>
  Effect.catch(Config.String(name), () =>
    usage(`--${flag}: that environment variable is not set or empty`),
  );

export const secret = Effect.fn("Input.secret")(function* (name: string, source: SecretSource) {
  if (Option.isSome(source.file) && Option.isSome(source.env)) {
    return yield* usage(`pass one of --${name}-file or --${name}-env`);
  }
  if (Option.isSome(source.file)) {
    const read = yield* secretFile(`${name}-file`, source.file.value);
    return Option.some(Redacted.make(read));
  }
  if (Option.isNone(source.env)) return Option.none<Redacted.Redacted<string>>();
  const read = yield* secretVariable(`${name}-env`, source.env.value);
  return Option.some(Redacted.make(read));
});

export const requiredSecret = (name: string, source: SecretSource) =>
  Effect.flatMap(
    secret(name, source),
    Option.match({
      onNone: () => usage(`pass --${name}-file (- for stdin) or --${name}-env`),
      onSome: Effect.succeed,
    }),
  );
