import { Argument, Flag } from "effect/cli";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";

import { EXIT, invalidInput, stop, usage } from "./CliErrors.ts";

/** The path that names stdin wherever a command reads a local file. */
export const STDIN = "-";

const stdin = Effect.flatMap(Stdio.Stdio, (stdio) =>
  stdio.stdin.pipe(Stream.decodeText(), Stream.mkString),
);

const unreadable = (from: string) => (error: { readonly message: string }) =>
  stop(EXIT.failed, `error: cannot read ${from === STDIN ? "stdin" : from}: ${error.message}`);

/** The whole content of a local file, or of stdin for `-`, as bytes. */
export const bytes = Effect.fn("Input.bytes")(function* (from: string) {
  const fs = yield* FileSystem.FileSystem;
  const read = from === STDIN ? Stream.mkUint8Array((yield* Stdio.Stdio).stdin) : fs.readFile(from);
  return yield* read.pipe(Effect.catch(unreadable(from)));
});

/** The whole text of a local file, or of stdin for `-`. */
export const text = Effect.fn("Input.text")(function* (from: string) {
  const fs = yield* FileSystem.FileSystem;
  const read = from === STDIN ? stdin : fs.readFileString(from);
  return yield* read.pipe(Effect.catch(unreadable(from)));
});

/**
 * Like {@link text}, but reads at most `maxBytes + 1` bytes and is `None` when the source holds
 * more than `maxBytes`, so a huge file or an endless pipe is never read whole.
 */
export const bounded = Effect.fn("Input.bounded")(function* (from: string, maxBytes: number) {
  const fs = yield* FileSystem.FileSystem;
  const bytes =
    from === STDIN ? (yield* Stdio.Stdio).stdin : fs.stream(from, { bytesToRead: maxBytes + 1 });
  const chunks = yield* bytes.pipe(
    Stream.mapAccum(
      () => 0,
      (total, chunk: Uint8Array) =>
        [total + chunk.length, [[total + chunk.length, chunk]]] as const,
    ),
    Stream.takeUntil(([total]) => total > maxBytes),
    Stream.runCollect,
    Effect.catch(unreadable(from)),
  );
  const total = chunks.at(-1)?.[0] ?? 0;
  if (total > maxBytes) return Option.none<string>();
  const joined = new Uint8Array(total);
  let at = 0;
  for (const [, chunk] of chunks) {
    joined.set(chunk, at);
    at += chunk.length;
  }
  return Option.some(new TextDecoder().decode(joined));
});

/**
 * A JSON payload read with {@link text}, decoded by the endpoint's own schema; `strict` refuses
 * keys the schema does not name instead of dropping them.
 */
export const json = Effect.fn("Input.json")(function* <A>(
  schema: Schema.Codec<A, unknown>,
  from: string,
  mode: "lenient" | "strict" = "lenient",
) {
  const read = yield* text(from);
  const options = mode === "strict" ? { onExcessProperty: "error" as const } : {};
  return yield* Schema.decodeEffect(Schema.fromJsonString(schema))(read, options).pipe(
    Effect.catchTags({
      SchemaError: (error) => invalidInput(from === STDIN ? "stdin" : from, error),
    }),
  );
});

/** A positional path to a local file; `-` reads stdin. */
export const fileArgument = (name: string, description: string) =>
  Argument.String(name).pipe(Argument.withDescription(`${description} (- for stdin)`));

/**
 * Flags naming where a secret comes from: a file (`-` for stdin) or an environment variable,
 * never the command line, which shell history and process listings keep.
 */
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

const withoutNewline = (value: string) => value.replace(/\r?\n$/u, "");

/** The secret a {@link secretFlags} pair names, if any; a file loses one trailing newline. */
export const secret = Effect.fn("Input.secret")(function* (name: string, source: SecretSource) {
  if (Option.isSome(source.file) && Option.isSome(source.env)) {
    return yield* usage(`pass at most one of --${name}-file or --${name}-env`);
  }
  if (Option.isSome(source.env)) {
    const variable = source.env.value;
    const value = yield* Config.Redacted(variable).pipe(
      Effect.catch(() => usage(`environment variable ${variable} is not set`)),
    );
    return Option.some(value);
  }
  if (Option.isNone(source.file)) return Option.none<Redacted.Redacted<string>>();
  const raw = yield* text(source.file.value);
  const read = withoutNewline(raw);
  if (read === "") return yield* usage(`--${name}-file ${source.file.value} was empty`);
  return Option.some(Redacted.make(read));
});

/** Like {@link secret}, failing with a usage error when neither source is given. */
export const requiredSecret = (name: string, source: SecretSource) =>
  Effect.flatMap(secret(name, source), (given) =>
    Option.match(given, {
      onNone: () => usage(`pass --${name}-file (- for stdin) or --${name}-env`),
      onSome: Effect.succeed,
    }),
  );
