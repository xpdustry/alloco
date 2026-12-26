import { Bytes } from "@alloco/contract";
import { Argument, Flag } from "effect/cli";
import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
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
 * more than `maxBytes`, so a huge file or an endless pipe is never read whole. With
 * `secretFlag` a failure names that flag only.
 */
export const bounded = Effect.fn("Input.bounded")(function* (
  from: string,
  maxBytes: number,
  secretFlag?: string,
) {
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
    Effect.catch((error) =>
      secretFlag === undefined
        ? unreadable(from)(error)
        : refuseSecret(secretFlag, `cannot read that file (${error.reason._tag})`),
    ),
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

/** Refuses where a secret was to come from by the flag alone: what was typed may be the secret. */
export const refuseSecret = (flag: string, problem: string) => usage(`--${flag}: ${problem}`);

export const withoutNewline = (value: string) => value.replace(/\r?\n$/u, "");

const MAX_SECRET_BYTES = Bytes.MiB;

/** The secret in a file, or on stdin for `-`, without the line break that ends it. */
export const secretFile = Effect.fn("Input.secretFile")(function* (
  flag: string,
  from: string,
  maxBytes: number = MAX_SECRET_BYTES,
) {
  // Room for the `\r\n` a file may end with.
  const read = yield* bounded(from, maxBytes + 2, flag);
  if (Option.isNone(read)) {
    return yield* refuseSecret(flag, `that file holds more than ${maxBytes} bytes`);
  }
  const value = withoutNewline(read.value);
  return value === "" ? yield* refuseSecret(flag, "that file is empty") : value;
});

export const secretVariable = (flag: string, name: string) =>
  Config.String(name).pipe(
    Effect.catch(() => refuseSecret(flag, "that environment variable is not set or empty")),
  );

export const secret = Effect.fn("Input.secret")(function* (name: string, source: SecretSource) {
  if (Option.isSome(source.file) && Option.isSome(source.env)) {
    return yield* usage(`pass at most one of --${name}-file or --${name}-env`);
  }
  const read = yield* Option.isSome(source.env)
    ? Effect.asSome(secretVariable(`${name}-env`, source.env.value))
    : Effect.transposeOption(Option.map(source.file, (from) => secretFile(`${name}-file`, from)));
  return Option.map(read, (value) => Redacted.make(value));
});

/**
 * Whether the environment variable `name` is set to nothing, which `Config` reads as not set. Its
 * provider still lists the name beside the others that share its prefix.
 */
export const isSetEmpty = Effect.fn("Input.isSetEmpty")(function* (name: string) {
  const provider = yield* ConfigProvider.ConfigProvider;
  const [last = name, ...before] = name.split("_").toReversed();
  const own = yield* Effect.option(provider.load([name]));
  const beside = yield* Effect.option(provider.load(before.toReversed()));
  return (
    Option.isSome(own) &&
    own.value === undefined &&
    Option.isSome(beside) &&
    beside.value?._tag === "Record" &&
    beside.value.keys.has(last)
  );
});

/** Like {@link secret}, failing with a usage error when neither source is given. */
export const requiredSecret = (name: string, source: SecretSource) =>
  Effect.flatMap(secret(name, source), (given) =>
    Option.match(given, {
      onNone: () => usage(`pass --${name}-file (- for stdin) or --${name}-env`),
      onSome: Effect.succeed,
    }),
  );
