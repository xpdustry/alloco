import { FileMode } from "@alloco/contract";
import * as Crypto from "@alloco/core/crypto/Crypto.ts";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import { EXIT, stop, usage } from "./CliErrors.ts";
import * as Render from "./CliRender.ts";
import * as Settings from "./CliSettings.ts";

const PRIVATE_DIRECTORY = FileMode.of({ owner: { r: true, w: true, x: true } });
const PRIVATE_FILE = FileMode.of({ owner: { r: true, w: true } });

const Stored = Schema.Struct({
  server: Schema.String,
  username: Schema.optionalKey(Schema.String),
  credential: Schema.Struct({
    kind: Schema.Literals(["session", "token"]),
    secret: Schema.RedactedFromValue(Schema.String),
  }),
});
export type Stored = typeof Stored.Type;

const StoredJson = Schema.fromJsonString(Stored);
const decodeStored = Schema.decodeUnknownEffect(StoredJson);
const encodeStored = Schema.encodeEffect(StoredJson);

export type Credential = Stored["credential"];

export interface Connection {
  readonly server: URL;
  readonly credential: Option.Option<Credential>;
  /** The node the stored login is for, when it is another one and so was left out. */
  readonly elsewhere: Option.Option<string>;
}

const directory = Effect.gen(function* () {
  const path = yield* Path.Path;
  const under = (variable: string, ...segments: ReadonlyArray<string>) =>
    Config.map(Config.NonEmptyString(variable), (base) => path.join(base, ...segments));
  // Windows sets no HOME outside POSIX shells and keeps settings in APPDATA.
  return yield* under("ALLOCO_CONFIG_DIR").pipe(
    Config.orElse(() => under("XDG_CONFIG_HOME", "alloco")),
    Config.orElse(() => under("HOME", ".config", "alloco")),
    Config.orElse(() => under("APPDATA", "alloco")),
  );
});

const file = Effect.map(Effect.zip(directory, Path.Path), ([dir, path]) =>
  path.join(dir, "config.json"),
);

export const read = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const at = yield* file;
  if (!(yield* fs.exists(at))) return Option.none<Stored>();
  return yield* fs.readFileString(at).pipe(
    Effect.flatMap(decodeStored),
    Effect.asSome,
    Effect.catch(() =>
      stop(EXIT.failed, `error: cannot read ${at}; delete it and sign in with alloco auth login`),
    ),
  );
});

/** Fails now what {@link write} would refuse later, before anything worth keeping is asked for. */
export const prepare = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const dir = yield* directory;
  yield* fs.makeDirectory(dir, { recursive: true, mode: PRIVATE_DIRECTORY });
  const link = yield* Effect.option(fs.readLink(dir));
  if (Option.isSome(link)) {
    return yield* stop(EXIT.failed, `error: ${dir} must be a directory, not a link`);
  }
  // Its owner could replace the file written in it. Root may change the mode of any directory.
  const { uid } = yield* fs.stat(dir);
  const isTheirs = Option.exists(uid, (owner) => owner !== (process.getuid?.() ?? owner));
  if (isTheirs) {
    return yield* stop(
      EXIT.failed,
      `error: ${dir} belongs to another user. Sign in as that user, or set ALLOCO_CONFIG_DIR to a directory of your own`,
    );
  }
  yield* fs.chmod(dir, PRIVATE_DIRECTORY);
});

export const write = Effect.fn("Credentials.write")(function* (stored: Stored) {
  yield* prepare;
  const fs = yield* FileSystem.FileSystem;
  const at = yield* file;
  const temporary = `${at}.${Crypto.randomHex(12)}.tmp`;
  const text = yield* encodeStored(stored);
  yield* fs.writeFileString(temporary, `${text}\n`, { flag: "wx", mode: PRIVATE_FILE }).pipe(
    Effect.andThen(fs.rename(temporary, at)),
    Effect.onError(() => Effect.ignore(fs.remove(temporary))),
  );
  return at;
});

export const remove = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const at = yield* file;
  yield* fs.remove(at, { force: true });
  return at;
});

export const parseServer = (server: string) => {
  const url = URL.parse(server);
  return url !== null && (url.protocol === "http:" || url.protocol === "https:")
    ? Effect.succeed(url)
    : usage("the node's URL must start with http:// or https://");
};

/** `secret` as a credential, or a refusal of what no HTTP header carries, naming its `source`. */
export const tokenOf = (secret: Redacted.Redacted<string>, source: string) =>
  /^[!-~]+$/u.test(Redacted.value(secret))
    ? Effect.succeed<Credential>({ kind: "token", secret })
    : usage(`${source}: a token is one line without spaces`);

const envToken = Effect.flatMap(
  Config.option(Config.Redacted("ALLOCO_TOKEN")),
  Option.match({
    onNone: () => Effect.succeedNone,
    onSome: (secret) => Effect.asSome(tokenOf(secret, "ALLOCO_TOKEN")),
  }),
);

/**
 * The node and the credential to call it with: flags, then the environment, then the stored login,
 * which is sent only to the node it was made on.
 */
export const resolve = Effect.gen(function* () {
  const stored = yield* read;
  const flag = yield* Settings.Server;
  const env = yield* Config.option(Config.NonEmptyString("ALLOCO_URL"));
  const server = yield* parseServer(
    Option.getOrElse(
      Option.firstSomeOf([flag, env, Option.map(stored, (login) => login.server)]),
      () => "http://127.0.0.1:4180",
    ),
  );
  const token = yield* envToken;
  const own = Option.filter(stored, (login) => login.server === server.origin);
  const connection: Connection = {
    server,
    credential: Option.orElse(token, () => Option.map(own, (login) => login.credential)),
    elsewhere:
      Option.isNone(token) && Option.isNone(own)
        ? Option.map(stored, (login) => login.server)
        : Option.none(),
  };
  return connection;
});

/** Says which node a login left out is for, and how to sign in on the one called. */
export const elsewhereNote = ({ server, elsewhere }: Connection) =>
  Option.map(
    elsewhere,
    (origin) =>
      `your login is for ${origin}; this command targets ${server.origin}; sign in with: alloco auth login --server ${server.origin} --username NAME`,
  );

/** Says when a flag or the environment wins over the login just stored. */
export const warnIfOverridden = Effect.fn("Credentials.warnIfOverridden")(function* (
  stored: Stored,
) {
  const next = yield* resolve;
  const used =
    next.server.origin === stored.server &&
    Option.exists(
      next.credential,
      (held) => Redacted.value(held.secret) === Redacted.value(stored.credential.secret),
    );
  if (used) return;
  yield* Render.err(
    "warning: --server, ALLOCO_URL or ALLOCO_TOKEN overrides the login just stored; unset it to use that login.",
  );
});
