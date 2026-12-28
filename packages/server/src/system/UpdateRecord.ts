/**
 * What an update leaves on disk, outside SQLite so that boot can read it before the store opens.
 *
 * `update.running.json` is there from before the old node stops until the update is over. While it
 * is, the node takes no changes, and only the container it names may open the database. The copy
 * of the database goes once a node was accepted: without it, nothing is ever put back.
 */
import { FileMode } from "@alloco/contract";
import { ContainerId } from "@alloco/runtime/engine/EngineTypes.ts";
import { BindMount, ImageId } from "@alloco/runtime/engine/SelfObjects.ts";
import { Host } from "@alloco/runtime/host/Host.ts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { binDirOf, shellQuote } from "./InstallSettings.ts";

/** What `Marker` looks like. A release that changes it must refuse a newer one, as this does. */
const FORMAT = 1;
const MARKER = "update.running.json";
const FILE = "update.json";
export const DATABASE_COPY = "update.alloco.db";
export const SETTINGS_COPY = "update.settings.json";

const PRIVATE_FILE = FileMode.of({ owner: { r: true, w: true } });
const MAX_BYTES = 1024 * 1024;

export const LaunchSettings = Schema.Struct({
  name: Schema.NonEmptyString,
  env: Schema.Record(Schema.String, Schema.String),
  mounts: Schema.Array(BindMount),
  /** Has the output of the node's containers. */
  logDir: Schema.NonEmptyString,
  labels: Schema.Record(Schema.String, Schema.String).pipe(Schema.optionalKey),
});
export type LaunchSettings = typeof LaunchSettings.Type;

export const LaunchSettingsJson = Schema.fromJsonString(LaunchSettings);

export type Role = "candidate" | "previous";

export const resumeDirection = (boots: Role, accepted: boolean, back: boolean) => {
  if (boots === "previous") return "previous";
  if (accepted) return "accepted";
  return back ? "previous" : "candidate";
};

/**
 * Builds the ticket stored in `ALLOCO_UPDATE_ID` and the `alloco.update` label so `BootGuard`
 * admits only the container that the update made for `role`.
 */
export const ticketOf = (updateId: string, role: Role) =>
  role === "candidate" ? updateId : `${updateId}.previous`;

/** `restart` recreates the node with the image it ran, so settings that apply on restart do. */
const Kind = Schema.Literals(["update", "restart"]);

export const Marker = Schema.Struct({
  format: Schema.Literal(FORMAT),
  /** The release that wrote it. Every release can read this and `format`. */
  release: Schema.NonEmptyString,
  updateId: Schema.NonEmptyString,
  kind: Kind,
  /** The one container that may open the database. The previous one: the update goes back. */
  boots: Schema.Literals(["candidate", "previous"]),
  oldId: ContainerId,
  /** Made from the old image before the old node stops, and first started to go back. */
  previousId: ContainerId,
  previousDigest: Schema.NullOr(Schema.String),
  imageId: ImageId,
  to: Schema.Struct({
    version: Schema.NonEmptyString,
    digest: Schema.NonEmptyString,
    /** The release's gateway and builder images, set in the candidate's `launch.json`. */
    gatewayImage: Schema.NonEmptyString.pipe(Schema.optionalKey),
    builderImage: Schema.NonEmptyString.pipe(Schema.optionalKey),
  }),
  /** SHA-256 of the copies. Without them, the candidate was never started. */
  copies: Schema.NullOr(Schema.Struct({ database: Schema.String, settings: Schema.String })),
  failure: Schema.NullOr(Schema.String),
  updatedAt: Schema.Int,
});
export type Marker = typeof Marker.Type;

const Last = Schema.Struct({
  updateId: Schema.NonEmptyString,
  kind: Kind.pipe(Schema.withDecodingDefaultKey(Effect.succeed("update" as const))),
  stage: Schema.Literals(["done", "rolled_back"]),
  to: Schema.Struct({ version: Schema.NonEmptyString }),
  failure: Schema.NullOr(Schema.String),
  updatedAt: Schema.Int,
});

export type Stage = (typeof Last.Type)["stage"] | "running" | "rolling_back";
export type Next = "none" | "on" | "back" | "either";

export interface UpdateRecord extends Omit<typeof Last.Type, "stage"> {
  readonly stage: Stage;
  readonly next: Next;
}

const Head = Schema.Struct({ format: Schema.Int, release: Schema.String });
const decodeHead = Schema.decodeUnknownEffect(Schema.fromJsonString(Head));
const MarkerJson = Schema.fromJsonString(Marker);
const decodeMarker = Schema.decodeUnknownEffect(MarkerJson);
const encodeMarker = Schema.encodeEffect(MarkerJson);
const LastJson = Schema.fromJsonString(Last);
const decodeLast = Schema.decodeUnknownEffect(LastJson);
const oldUpdate = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({ stage: Schema.Literals(["running", "rolling_back", "awaiting_previous"]) }),
  ),
);
const encodeLast = Schema.encodeEffect(LastJson);

/** Once a filesystem has seen a disk error, only mounting it again brings it back. */
export const DISK_ADVICE =
  "Check the data disk and reboot the host. Then run `alloco update resume`.";

class UpdateRecordUnreadable extends Schema.TaggedError<UpdateRecordUnreadable>()(
  "UpdateRecordUnreadable",
  {
    path: Schema.String,
    detail: Schema.String,
    /** The disk did not give the file, which may be whole. */
    isDiskError: Schema.Boolean,
    /** The later release that wrote the file, which is whole. */
    newer: Schema.String.pipe(Schema.optionalKey),
    previousCommand: Schema.String.pipe(Schema.optionalKey),
  },
) {
  override get message() {
    if (this.previousCommand !== undefined) {
      return `${this.detail} If the updater stopped, run this on the host:\n${this.previousCommand}`;
    }
    if (this.newer !== undefined) {
      return `Alloco ${this.newer} began this update, and this alloco is too old to read it. Finish it with the alloco of ${this.newer}: \`alloco update resume\``;
    }
    if (this.isDiskError) return `${this.path} cannot be read (${this.detail}). ${DISK_ADVICE}`;
    return `${this.path} is unreadable (${this.detail}); repair or remove it by hand before going on.`;
  }
}

const readText = Effect.fnUntraced(function* (dataDir: string, file: string) {
  const host = yield* Host;
  const found = yield* host.readFile(dataDir, file, { maxBytes: MAX_BYTES }).pipe(
    Effect.mapError((error) =>
      UpdateRecordUnreadable.make({
        path: `${dataDir}/${file}`,
        detail: error.message,
        isDiskError: error._tag === "HostFsError" && !/\b(?:EACCES|EPERM)\b/u.test(error.detail),
      }),
    ),
  );
  return Option.map(found, ({ content }) => new TextDecoder().decode(content));
});

const unreadable = (path: string) => (error: { readonly message: string }) =>
  UpdateRecordUnreadable.make({ path, detail: error.message, isDiskError: false });

export const readMarker = Effect.fnUntraced(function* (dataDir: string) {
  const path = `${dataDir}/${MARKER}`;
  const text = yield* readText(dataDir, MARKER);
  if (Option.isNone(text)) return Option.none<Marker>();
  const { format, release } = yield* Effect.mapError(decodeHead(text.value), unreadable(path));
  if (format > FORMAT) {
    const detail = `format ${format}`;
    return yield* UpdateRecordUnreadable.make({ path, detail, isDiskError: false, newer: release });
  }
  return yield* Effect.asSome(Effect.mapError(decodeMarker(text.value), unreadable(path)));
});

/** Whether the copy of the database is there. A disk that does not say so fails: it is no answer. */
const hasCopy = Effect.fnUntraced(function* (dataDir: string) {
  const host = yield* Host;
  return yield* host.statPath(dataDir, DATABASE_COPY).pipe(
    Effect.mapBoth({
      onSuccess: Option.isSome,
      onFailure: (error) =>
        UpdateRecordUnreadable.make({
          path: `${dataDir}/${DATABASE_COPY}`,
          detail: error.message,
          isDiskError: true,
        }),
    }),
  );
});

/**
 * Whether a node was accepted, the new one or the one before: the copies were made, and the one of
 * the database is gone. Nothing may be put back any more.
 */
export const isAccepted = (dataDir: string, { copies }: Pick<Marker, "copies">) =>
  copies === null ? Effect.succeed(false) : Effect.map(hasCopy(dataDir), (is) => !is);

export const direction = Effect.fnUntraced(function* (
  dataDir: string,
  marker: Marker,
  back: boolean,
) {
  const accepted = marker.boots === "candidate" && (yield* isAccepted(dataDir, marker));
  return resumeDirection(marker.boots, accepted, back);
});

const status = {
  previous: { stage: "rolling_back", next: "back" },
  accepted: { stage: "done", next: "on" },
  candidate: { stage: "running", next: "either" },
} as const;

export const read = Effect.fn("UpdateRecord.read")(function* (dataDir: string) {
  const marker = yield* readMarker(dataDir);
  if (Option.isSome(marker)) {
    const { updateId, kind, to, failure, updatedAt } = marker.value;
    const shown = { updateId, kind, to: { version: to.version }, failure, updatedAt };
    const way = status[yield* direction(dataDir, marker.value, false)];
    return Option.some<UpdateRecord>({ ...shown, ...way });
  }
  return yield* readLast(dataDir);
});

export const readLast = Effect.fnUntraced(function* (dataDir: string) {
  const text = yield* readText(dataDir, FILE);
  if (Option.isNone(text)) return Option.none<UpdateRecord>();
  const last = yield* Effect.mapError(decodeLast(text.value), (error) => {
    const path = `${dataDir}/${FILE}`;
    if (Option.isNone(oldUpdate(text.value))) return unreadable(path)(error);
    const binary = shellQuote(`${binDirOf(dataDir)}/alloco.before-update`);
    return UpdateRecordUnreadable.make({
      path,
      detail:
        "An older updater started this update. Update to v2026.12.15 before installing this version.",
      isDiskError: false,
      previousCommand: `chmod u+x ${binary} && ${binary} update resume --data-dir ${shellQuote(dataDir)}`,
    });
  });
  return Option.some<UpdateRecord>({ ...last, next: "none" });
});

/** Whether an update is not over, or cannot be read to tell (matching `BootGuard`). */
export const unsettled = (dataDir: string) =>
  read(dataDir).pipe(
    Effect.map(Option.exists(({ next }) => next !== "none")),
    Effect.catchTags({
      UpdateRecordUnreadable: (error) =>
        Effect.as(Effect.logWarning("update record unreadable", error.message), true),
    }),
  );

/** A new file, synced and renamed, then its directory synced. */
const write = Effect.fnUntraced(function* (dataDir: string, file: string, text: string) {
  const host = yield* Host;
  yield* host.writeFileAt(dataDir, file, new TextEncoder().encode(`${text}\n`), {
    mode: PRIVATE_FILE,
  });
});

export const writeMarker = Effect.fn("UpdateRecord.writeMarker")(function* (
  dataDir: string,
  marker: Omit<Marker, "format">,
) {
  const text = yield* Effect.orDie(encodeMarker({ ...marker, format: FORMAT }));
  yield* write(dataDir, MARKER, text);
});

export const writeLast = Effect.fn("UpdateRecord.writeLast")(function* (
  dataDir: string,
  last: typeof Last.Type,
) {
  const text = yield* Effect.orDie(encodeLast(last));
  yield* write(dataDir, FILE, text);
});

export const removeMarker = (dataDir: string) =>
  Effect.flatMap(Host, (host) => host.removePath(dataDir, MARKER));
