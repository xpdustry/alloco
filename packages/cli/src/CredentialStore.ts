// oxlint-disable-next-line effecttsgo/node-builtin-import -- O_CREAT | O_EXCL | O_NOFOLLOW constants for safe private credential writes; FileSystem does not expose them.
import * as NodeFS from "node:fs";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- lstat ownership/mode verification and exclusive O_NOFOLLOW opens for private credential writes.
import * as NodeFSP from "node:fs/promises";

import { type Access, ClientProblems, FileMode, MissingRights } from "@alloco/contract";
import * as Crypto from "@alloco/core/crypto/Crypto.ts";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import * as Exit from "./CliErrors.ts";
import * as Render from "./CliRender.ts";
import * as Settings from "./CliSettings.ts";
import * as Input from "./FileInput.ts";

const DEFAULT_SERVER = "http://127.0.0.1:4180";

const PRIVATE_DIRECTORY = FileMode.of({ owner: { r: true, w: true, x: true } });
const PRIVATE_FILE = FileMode.of({ owner: { r: true, w: true } });
const GROUP_OR_OTHER_WRITE = FileMode.of({ owner: {}, group: { w: true }, other: { w: true } });

const StoredCredential = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("session"), secret: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("token"), secret: Schema.String }),
]);

const Stored = Schema.Struct({
  server: Schema.String,
  username: Schema.optionalKey(Schema.String),
  credential: StoredCredential,
});
export type Stored = typeof Stored.Type;

const StoredJson = Schema.fromJsonString(Stored);
const decodeStored = Schema.decodeUnknownEffect(StoredJson);
const encodeStored = Schema.encodeEffect(StoredJson);

export type Credential =
  | { readonly kind: "token"; readonly secret: Redacted.Redacted<string> }
  | { readonly kind: "session"; readonly secret: Redacted.Redacted<string> };

export interface Connection {
  readonly server: URL;
  readonly credential: Option.Option<Credential>;
}

const directory = Effect.gen(function* () {
  const path = yield* Path.Path;
  const explicit = yield* Config.option(Config.NonEmptyString("ALLOCO_CONFIG_DIR"));
  if (Option.isSome(explicit)) return explicit.value;
  const xdg = yield* Config.option(Config.NonEmptyString("XDG_CONFIG_HOME"));
  if (Option.isSome(xdg)) return path.join(xdg.value, "alloco");
  // Windows sets no `HOME` outside POSIX shells such as Git Bash; it keeps per-user settings in `APPDATA`.
  const home = yield* Config.NonEmptyString("HOME").pipe(
    Config.map((dir) => path.join(dir, ".config", "alloco")),
    Config.orElse(() =>
      Config.NonEmptyString("APPDATA").pipe(Config.map((dir) => path.join(dir, "alloco"))),
    ),
  );
  return home;
});

const file = Effect.map(Effect.zip(directory, Path.Path), ([dir, path]) =>
  path.join(dir, "config.json"),
);

export const read = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const at = yield* file;
  if (!(yield* fs.exists(at))) return Option.none<Stored>();
  const text = yield* fs.readFileString(at);
  const stored = yield* decodeStored(text);
  return Option.some(stored);
});

const { O_CREAT, O_EXCL, O_WRONLY } = NodeFS.constants;
// Windows has no `O_NOFOLLOW`; `O_EXCL` still refuses an existing path, links included.
const O_NOFOLLOW = NodeFS.constants.O_NOFOLLOW ?? 0;
/** Windows `lstat` reports synthetic 0666/0777 modes and ACLs guard the profile, so mode bits say nothing there. */
// oxlint-disable-next-line alloco/no-global-process-runtime -- cli/api cannot reach host/, and the platform never changes within a process.
const POSIX_MODES = process.platform !== "win32";

const describe = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause));

const fileIo = <A>(operation: string, target: string, run: () => Promise<A>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) => describe(cause),
  }).pipe(
    Effect.catch((detail) =>
      Exit.stop(Exit.EXIT.failed, `error: cannot ${operation} ${target}: ${detail}`),
    ),
  );

/** Refuses symlinks, foreign owners, or group/world-writable config directories; tightens to 0700. */
const ensurePrivateDirectory = Effect.fn("Credentials.ensurePrivateDirectory")(function* (
  dir: string,
) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs.makeDirectory(dir, { recursive: true, mode: PRIVATE_DIRECTORY });
  const stats = yield* fileIo("inspect", dir, () => NodeFSP.lstat(dir));
  if (!stats.isDirectory()) {
    return yield* Exit.stop(
      Exit.EXIT.failed,
      `error: ${dir} must be a regular directory, not a symlink or file`,
    );
  }
  const uid = process.getuid?.();
  if (uid !== undefined && stats.uid !== uid) {
    return yield* Exit.stop(Exit.EXIT.failed, `error: ${dir} is not owned by the current user`);
  }
  if (!POSIX_MODES) return;
  const mode = FileMode.fromStat(stats.mode);
  if ((mode & GROUP_OR_OTHER_WRITE) !== 0) {
    return yield* Exit.stop(
      Exit.EXIT.failed,
      `error: ${dir} is writable by group or others; restrict permissions to 0700`,
    );
  }
  if (!FileMode.isPrivate(mode)) {
    yield* fileIo("secure", dir, () => NodeFSP.chmod(dir, PRIVATE_DIRECTORY));
  }
});

/** Fails now what {@link write} would refuse later, before anything worth keeping is asked for. */
export const prepare = Effect.flatMap(directory, ensurePrivateDirectory);

export const write = Effect.fn("Credentials.write")(function* (stored: Stored) {
  const dir = yield* directory;
  const at = yield* file;
  yield* ensurePrivateDirectory(dir);
  const text = yield* encodeStored(stored);
  const temporary = `${at}.${Crypto.randomHex(12)}.tmp`;
  yield* Effect.acquireUseRelease(
    fileIo("create", at, () =>
      NodeFSP.open(temporary, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, PRIVATE_FILE),
    ),
    (handle) =>
      fileIo("write", at, () => handle.writeFile(`${text}\n`, "utf8")).pipe(
        Effect.andThen(fileIo("chmod", at, () => handle.chmod(PRIVATE_FILE))),
        Effect.andThen(fileIo("sync", at, () => handle.sync())),
      ),
    (handle) => Effect.ignore(fileIo("close", at, () => handle.close())),
  ).pipe(
    Effect.andThen(fileIo("replace", at, () => NodeFSP.rename(temporary, at))),
    Effect.onError(() => Effect.ignore(fileIo("unlink", at, () => NodeFSP.unlink(temporary)))),
  );
  return at;
});

export const remove = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const at = yield* file;
  if (yield* fs.exists(at)) yield* fs.remove(at);
  return at;
});

const credentialOf = (stored: Stored["credential"]): Credential => ({
  kind: stored.kind,
  secret: Redacted.make(stored.secret),
});

export const parseServer = (server: string, flag = "--server") => {
  const url = URL.parse(server);
  return url !== null && (url.protocol === "http:" || url.protocol === "https:")
    ? Effect.succeed(url)
    : Exit.usage(`invalid ${flag} "${server}": expected an http:// or https:// URL`);
};

/**
 * What this run's {@link resolve} dropped: a stored login is sent only to the node it was made on,
 * so a refusal there says which node that is and how to sign in on it. Names both nodes, never the
 * login itself.
 */
export const loginElsewhere = Effect.map(Settings.Resolved, (resolved) =>
  Option.fromUndefinedOr(resolved?.elsewhere),
);

/** Leaves the note out: a refused `auth login` is about the password, not the login stored. */
export const forgetElsewhere = Effect.map(Settings.Resolved, (resolved) => {
  if (resolved !== undefined) delete resolved.elsewhere;
});

/** What to do about `missing`, by whom this run called as: a person cannot be told to edit a token. */
export const adviceOn = (missing: ReadonlyArray<Access.MissingRight>) =>
  Effect.map(Settings.Resolved, (resolved) =>
    MissingRights.advice(missing, resolved?.caller ?? "token"),
  );

/**
 * `link` as a person can open it: the node leaves a link relative until it knows its public
 * address, for the client to resolve against the node it called.
 */
export const absoluteLink = (link: string) =>
  Effect.map(Settings.Resolved, (resolved) => ClientProblems.absoluteLink(link, resolved?.origin));

const TOKEN = /^[!-~]+$/u;

/** `secret` as a credential, or a refusal of what no HTTP header carries, naming its `source`. */
export const tokenOf = (secret: Redacted.Redacted<string>, source: string) =>
  TOKEN.test(Redacted.value(secret))
    ? Effect.succeed<Credential>({ kind: "token", secret })
    : Exit.usage(`${source}: a token is one line without spaces`);

/** The token in `ALLOCO_TOKEN`. Empty, as CI passes a secret it lacks, it is refused. */
export const envToken = Effect.gen(function* () {
  const secret = yield* Config.option(Config.Redacted("ALLOCO_TOKEN"));
  if (Option.isSome(secret)) return yield* Effect.asSome(tokenOf(secret.value, "ALLOCO_TOKEN"));
  if (yield* Input.isSetEmpty("ALLOCO_TOKEN")) {
    return yield* Exit.usage("ALLOCO_TOKEN is set but empty. Set it to a token, or unset it");
  }
  return Option.none<Credential>();
});

/**
 * Resolves the server URL and credential in precedence order: flags, environment variables, then
 * stored `config.json`. Stored logins apply only to the server origin they were created for.
 */
export const resolve = Effect.gen(function* () {
  const stored = yield* read;
  const flagServer = yield* Settings.Server;
  const envServer = yield* Config.option(Config.NonEmptyString("ALLOCO_URL"));
  const server = yield* parseServer(
    Option.getOrElse(
      Option.firstSomeOf([flagServer, envServer, Option.map(stored, (login) => login.server)]),
      () => DEFAULT_SERVER,
    ),
  );
  const token = yield* envToken;
  const sameNode = Option.filter(stored, (login) => login.server === server.origin);
  const credential = Option.orElse(token, () =>
    Option.map(sameNode, (login) => credentialOf(login.credential)),
  );
  const connection: Connection = { server, credential };
  const resolved = yield* Settings.Resolved;
  if (resolved !== undefined) {
    resolved.origin = server.origin;
    resolved.caller = Option.exists(credential, ({ kind }) => kind === "session")
      ? "person"
      : "token";
    delete resolved.elsewhere;
    if (Option.isNone(token) && Option.isSome(stored) && Option.isNone(sameNode)) {
      resolved.elsewhere = `your login is for ${stored.value.server}; this command targets ${server.origin}; sign in with: alloco auth login --server ${server.origin} --username NAME`;
    }
  }
  return connection;
});

/** Stored logins yield to flags and the environment, which would leave what was just stored unused. */
export const warnIfOverridden = Effect.fn("Credentials.warnIfOverridden")(function* (
  origin: string,
  secret: string,
) {
  const next = yield* resolve;
  const used =
    next.server.origin === origin &&
    Option.exists(next.credential, (held) => Redacted.value(held.secret) === secret);
  if (used) return;
  yield* Render.err(
    "warning: --server, ALLOCO_URL or ALLOCO_TOKEN overrides the login just stored; unset it to use that login.",
  );
});
