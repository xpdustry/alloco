/**
 * The mod manager shows every file in a server's mods folder and changes only the exact file a
 * person picked: a change names the file and its sha256, and Files checks those bytes when it acts.
 * Where a file came from is kept in `mod_source` after the file is in place, and is information
 * only. A file whose name and sha256 do not match a record has no source and no update.
 */
import type { Errors, Ids, Mods as Wire } from "@alloco/contract";
import * as Crypto from "@alloco/core/crypto/Crypto.ts";
import type { ByteRange } from "@alloco/runtime/host/HostResults.ts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { Authorizer } from "#access/Authorizer.ts";
import type { Principal } from "#access/PrincipalLoader.ts";
import { Units } from "#catalog/UnitService.ts";
import { refused } from "#storage/files/PathAccess.ts";
import type { Change, Expect, FilesReadFailure } from "#storage/UnitFilesService.ts";
import { Files } from "#storage/UnitFilesService.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { Conflict, NotFound } from "#store/StoreErrors.ts";
import { WriteSql } from "#store/WriteSql.ts";
import * as HttpsFetch from "#system/HttpsFetch.ts";

import * as Hjson from "./Hjson.ts";
import { type Listing, ModSources } from "./ModSources.ts";
import * as Zip from "./ZipEntries.ts";

const OFF = ".disabled";
const MOD_FILE = /\.(?:jar|zip)$/iu;
const META_FILES = ["mod.json", "mod.hjson", "plugin.json", "plugin.hjson"];
const MAX_META_BYTES = 256 * 1024;
const decoder = new TextDecoder();

const SourceRow = Schema.Struct({
  path: Schema.String,
  sha256: Schema.String,
  repo: Schema.String,
  release: Schema.String,
  listed_version: Schema.NullOr(Schema.String),
});
type SourceRow = typeof SourceRow.Type;

interface Meta {
  readonly name: string | null;
  readonly version: string | null;
  readonly minGameVersion: string | null;
  readonly reach: Wire.ModReach | null;
  /** The game build a server jar's `version.properties` names. */
  readonly build: string | null;
}
const NO_META: Meta = { name: null, version: null, minGameVersion: null, reach: null, build: null };

/** Arc's `Colors` and the names Mindustry adds, which `Strings.stripColors` removes with `[]` and `[#hex]`. */
const COLOR_TAG =
  /\[(?:#[\da-f]{1,8}|clear|black|white|(?:light_?|dark_?)?gr[ae]y|blue|navy|royal|slate|sky|cyan|teal|green|acid|lime|forest|olive|yellow|gold|goldenrod|orange|brown|tan|brick|red|scarlet|crimson|coral|salmon|pink|magenta|purple|violet|maroon|accent|unlaunched|highlight|stat|negstat)?\]/giu;

/** Mindustry draws its icon font from the private use area, and `Strings.stripGlyphs` removes it. */
const GLYPH = /[\uE000-\uF8FF]/gu;

const shown = (text: unknown, max = 200) => {
  if (typeof text !== "string") return null;
  let plain = text;
  for (let last = ""; last !== plain;) {
    last = plain;
    plain = plain.replaceAll(COLOR_TAG, "");
  }
  plain = plain.replaceAll(GLYPH, "").trim();
  if (plain === "") return null;
  return plain.length <= max ? plain : `${plain.slice(0, max - 1).trimEnd()}…`;
};

const partsOf = (build: string) => {
  const match = /^(\d+)(?:\.(\d+))?$/u.exec(build.trim());
  return match === null ? null : [Number(match[1]), Number(match[2] ?? "0")];
};

/** Mindustry's `Version.isAtLeast`, and unknown when either side is not a build number. */
const fitOf = (build: string | null, minimum: string | null): Wire.ModFit => {
  const have = build === null ? null : partsOf(build);
  const need = minimum === null ? null : partsOf(minimum);
  if (have === null || need === null) return "unknown";
  const [major = 0, minor = 0] = have;
  const [needMajor = 0, needMinor = 0] = need;
  return major > needMajor || (major === needMajor && minor >= needMinor) ? "fits" : "too_new";
};

const metaFrom = (file: string, text: string | undefined): Meta => {
  if (file === "version.properties") {
    return { ...NO_META, build: /^build=(\d+(?:\.\d+)?)\s*$/mu.exec(text ?? "")?.[1] ?? null };
  }
  const fields = text === undefined ? undefined : Hjson.parse(text);
  if (!Hjson.isFields(fields)) return NO_META;
  const hidden = fields["hidden"] === true || fields["hidden"] === "true";
  return {
    name: shown(fields["displayName"]) ?? shown(fields["name"]),
    version: shown(fields["version"]),
    minGameVersion: shown(fields["minGameVersion"]),
    reach: file.startsWith("plugin.") || hidden ? "server" : "players",
    build: null,
  };
};

/** Reads the metadata Mindustry reads: at the root, in `assets/`, or in a zip's only folder. */
const metaOf = Effect.fnUntraced(function* <E>(read: Zip.Reader<E, never>, size: number) {
  const entries = yield* Zip.entries(read, size);
  const listed = Option.getOrElse(entries, () => []);
  const names = new Map(listed.map((entry) => [entry.name, entry]));
  const roots = new Set(listed.map((entry) => entry.name.split("/")[0] ?? ""));
  const folder = roots.size === 1 ? [`${[...roots][0]}/`, `${[...roots][0]}/assets/`] : [];
  const places = ["", "assets/", ...folder].flatMap((prefix) =>
    META_FILES.map((file) => prefix + file),
  );
  const found = [...places, "version.properties"].find((place) => names.has(place));
  const entry = found === undefined ? undefined : names.get(found);
  if (found === undefined || entry === undefined) return NO_META;
  const bytes = yield* Zip.contents(read, entry, MAX_META_BYTES);
  return metaFrom(
    found.split("/").at(-1) ?? "",
    Option.getOrUndefined(Option.map(bytes, (each) => decoder.decode(each))),
  );
});

interface Downloaded {
  readonly chunks: ReadonlyArray<Uint8Array>;
  readonly size: number;
  readonly sha256: string;
  readonly ext: "jar" | "zip";
  readonly release: string;
  readonly listedVersion: string | null;
}

const conflict = (code: Errors.ConflictCode, detail: string) => Conflict.make({ code, detail });

const baseOf = (name: string) => (name.endsWith(OFF) ? name.slice(0, -OFF.length) : name);

/** The volume holding `path`, and the path inside it, or null when no volume holds it. */
const placeOf = (
  roots: ReadonlyArray<{ readonly volumeId: Ids.VolumeId; readonly target: string }>,
  path: string,
) => {
  const [mount] = roots
    .filter((each) => path.startsWith(`${each.target}/`))
    .toSorted((a, b) => b.target.length - a.target.length);
  return mount === undefined
    ? null
    : { volumeId: mount.volumeId, path: path.slice(mount.target.length + 1) };
};
/** The file name `request` points at, or null when it is not directly in `directory` now. */
const nameIn = (
  roots: ReadonlyArray<{ readonly volumeId: Ids.VolumeId; readonly target: string }>,
  directory: string,
  request: { readonly volumeId: Ids.VolumeId; readonly path: string },
) => {
  const root = roots.find((each) => each.volumeId === request.volumeId);
  const full = root === undefined ? "" : `${root.target}/${request.path}`;
  const file = full.startsWith(`${directory}/`) ? full.slice(directory.length + 1) : "";
  return file === "" || file.includes("/") ? null : file;
};

type Place = ReturnType<typeof placeOf>;

const writeOf = (path: string, expect: Expect, found: Downloaded): Change => ({
  op: "write",
  path,
  expect,
  bytes: found.size,
  content: Stream.fromIterable(found.chunks),
});

type Shape = Effect.Success<typeof make>;

export class Mods extends Context.Service<Mods, Shape>()("alloco/mods/Mods") {}

const make = Effect.gen(function* () {
  const files = yield* Files;
  const units = yield* Units;
  const sources = yield* ModSources;
  const authorizer = yield* Authorizer;
  const readDb = yield* ReadDb;
  const facts = new Map<string, { readonly sha256: string; readonly meta: Meta }>();

  const readerOf = (principal: Principal, unit: Ids.UnitId, path: string) =>
    Effect.map(files.download(principal, unit, path), (download) => {
      const content = (range?: ByteRange) =>
        download
          .content(range)
          .pipe(
            Stream.catchTag("FileUnreadable", (error) => Stream.fail(refused(path, error.reason))),
          );
      const read = (offset: number, length: number) =>
        Effect.map(Stream.runCollect(content({ offset, length })), (chunks) =>
          HttpsFetch.joined(
            chunks,
            chunks.reduce((sum, chunk) => sum + chunk.length, 0),
          ),
        );
      return { size: download.bytes, content, read };
    });

  const unitOf = Effect.fn("Mods.unitOf")(function* (principal: Principal, id: Ids.UnitId) {
    yield* authorizer.read(principal, (viewer) => viewer.require("files.read", { unit: id }));
    const { value: unit } = yield* units.get(principal, id);
    if (unit.mods === null) {
      return yield* conflict(
        "mods_off",
        "This server does not have the mod manager on. Turn it on in Settings.",
      );
    }
    return { unit, mods: unit.mods };
  });

  /** A file's sha256 and metadata, read once per inode, change time and size. */
  const factsOf = (principal: Principal, id: Ids.UnitId, path: string, stamp: string) => {
    const key = `${id}:${path}:${stamp}`;
    const known = facts.get(key);
    if (known !== undefined) return Effect.succeed(known);
    return readerOf(principal, id, path).pipe(
      Effect.flatMap((opened) =>
        Effect.all(
          {
            meta: metaOf(opened.read, opened.size).pipe(Effect.orElseSucceed(() => NO_META)),
            sha256: Stream.runFold(opened.content(), Crypto.sha256Stream, (hash, chunk) => {
              hash.update(chunk);
              return hash;
            }).pipe(Effect.map((hash) => hash.digestHex())),
          },
          { concurrency: 1 },
        ),
      ),
      Effect.map((found) => {
        if (facts.size > 4096) facts.clear();
        facts.set(key, found);
        return found;
      }),
    );
  };

  /** The build of the server jar beside `config`: shown, never used to allow a change. */
  const gameBuild = Effect.fn("Mods.gameBuild")(function* (
    principal: Principal,
    id: Ids.UnitId,
    directory: string,
  ) {
    const root = directory.split("/").slice(0, -2).join("/");
    const listed = yield* Effect.option(files.listDir(principal, id, root || "/"));
    const jars = Option.getOrUndefined(listed)?.entries.filter(
      (entry) => entry.type === "file" && /^server.*\.jar$/u.test(entry.name),
    );
    const jar = jars?.find((entry) => entry.name === "server.jar") ?? jars?.[0];
    if (jar === undefined) return null;
    const found = yield* Effect.option(factsOf(principal, id, `${root}/${jar.name}`, jar.stamp));
    return Option.getOrUndefined(found)?.meta.build ?? null;
  });

  const sourcesAt = (place: Place, names: ReadonlyArray<string>) =>
    place === null || names.length === 0
      ? Effect.succeed<ReadonlyArray<SourceRow>>([])
      : readDb.read(
          ReadSql.use((sql) =>
            sql`
              SELECT path, sha256, repo, release, listed_version FROM mod_source
              WHERE volume_id = ${place.volumeId}
                AND ${sql.in(
                  "path",
                  names.map((name) => `${place.path}/${baseOf(name)}`),
                )}
            `.pipe(Rows.all(SourceRow)),
          ),
        );

  interface Row {
    readonly entry: Effect.Success<ReturnType<typeof files.listDir>>["entries"][number];
    readonly sha256: string | null;
    readonly meta: Meta;
  }

  const state = Effect.fn("Mods.state")(function* (principal: Principal, id: Ids.UnitId) {
    const { unit, mods } = yield* unitOf(principal, id);
    const { directory } = mods;
    const listing = yield* files.listDir(principal, id, directory).pipe(
      Effect.catchTags({
        FilesNotFound: () => Effect.succeed({ entries: [], truncated: false }),
      }),
    );
    const read = yield* Effect.forEach(
      listing.entries.filter(
        (entry) => entry.type === "directory" || MOD_FILE.test(baseOf(entry.name)),
      ),
      (entry): Effect.Effect<Row, FilesReadFailure> =>
        entry.type === "file"
          ? Effect.map(
              factsOf(principal, id, `${directory}/${entry.name}`, entry.stamp),
              (found) => ({ entry, ...found }),
            )
          : Effect.succeed({ entry, sha256: null, meta: NO_META }),
      { concurrency: 4 },
    );
    const roots = yield* files.listRoots(principal, id);
    const place = placeOf(roots, directory);
    const records = yield* sourcesAt(
      place,
      read.map(({ entry }) => entry.name),
    );
    const rows = read.map((row) => ({
      ...row,
      source:
        records.find(
          (record) =>
            record.path === `${place?.path}/${baseOf(row.entry.name)}` &&
            record.sha256 === row.sha256,
        ) ?? null,
    }));
    const build = yield* gameBuild(principal, id, directory);
    return { unit, directory, listing, build, rows, place };
  });

  type State = Effect.Success<ReturnType<typeof state>>;

  const restartNeeded = Effect.fn("Mods.restartNeeded")(function* (
    principal: Principal,
    current: State,
  ) {
    const startedAt = current.unit.runtime.startedAt;
    if (current.unit.observedState !== "running" || startedAt === null) return false;
    const parent = current.directory.split("/").slice(0, -1).join("/") || "/";
    const listed = yield* files.listDir(principal, current.unit.id, parent).pipe(Effect.option);
    const folder = Option.getOrUndefined(listed)?.entries.find(
      (entry) => entry.name === current.directory.split("/").at(-1),
    );
    return folder !== undefined && (folder.modifiedAt + 1) * 1000 > startedAt.epochMilliseconds;
  });

  const listOf = Effect.fn("Mods.listOf")(function* (
    principal: Principal,
    id: Ids.UnitId,
    listed: ReadonlyArray<Listing>,
    notice: string | null = null,
  ) {
    const current = yield* state(principal, id);
    const byRepo = new Map(listed.map((mod) => [mod.repo.toLowerCase(), mod]));
    const result: Wire.ModList = {
      game: "mindustry",
      directory: current.directory,
      build: current.build,
      truncated: current.listing.truncated,
      restartNeeded: yield* restartNeeded(principal, current),
      running: current.unit.observedState === "running",
      volumeId: current.place?.volumeId ?? null,
      folder: current.place?.path ?? null,
      notice,
      mods: current.rows.map(({ entry, sha256, meta, source }) => {
        const listing = source === null ? undefined : byRepo.get(source.repo.toLowerCase());
        const newer = listing?.version ?? null;
        return {
          file: entry.name,
          kind: entry.type === "file" ? "file" : entry.type === "directory" ? "folder" : "link",
          sha256,
          on: !entry.name.endsWith(OFF),
          name: meta.name ?? baseOf(entry.name).replace(MOD_FILE, ""),
          version: meta.version,
          minGameVersion: meta.minGameVersion,
          fit: fitOf(current.build, meta.minGameVersion),
          reach: meta.reach,
          sizeBytes: entry.size,
          source:
            source === null
              ? null
              : {
                  repo: source.repo,
                  release: source.release,
                  update: newer !== null && newer !== source.listed_version ? newer : null,
                },
          icon: (listing?.iconHash ?? null) !== null,
        };
      }),
    };
    return result;
  });

  const list = (principal: Principal, id: Ids.UnitId) =>
    Effect.flatMap(sources.known, (listed) => listOf(principal, id, listed));

  const checkUpdates = Effect.fn("Mods.checkUpdates")(function* (
    principal: Principal,
    id: Ids.UnitId,
  ) {
    yield* unitOf(principal, id);
    const listed = yield* sources.listing;
    return yield* listOf(principal, id, listed);
  });

  const listingOf = (repo: string) =>
    Effect.flatMap(sources.listing, (all) =>
      Effect.fromNullishOr(all.find((mod) => mod.repo.toLowerCase() === repo.toLowerCase())).pipe(
        Effect.mapError(() => NotFound.make({ resource: repo })),
      ),
    );

  /** The latest release, or the branch for a mod without Java; the download decides whether it fits. */
  const resolve = Effect.fn("Mods.resolve")(function* (listing: Listing, build: string | null) {
    const { repo } = listing;
    let url = `https://api.github.com/repos/${repo}/zipball`;
    let release = listing.updatedAt ?? "main";
    if (listing.java) {
      const released = yield* sources.latest(repo);
      const latest = Option.getOrUndefined(released);
      const asset =
        latest?.assets.find((each) => /\.jar$/iu.test(each.name)) ??
        latest?.assets.find((each) => /\.zip$/iu.test(each.name));
      if (latest === undefined || asset === undefined) {
        return yield* conflict(
          "mod_no_release",
          `${repo} does not have a release with a .jar or .zip file.`,
        );
      }
      url = asset.browser_download_url;
      release = latest.tag_name;
    }
    const { chunks, size, sha256 } = yield* sources.download(url);
    const meta = yield* metaOf(Zip.chunksReader(chunks), size).pipe(
      Effect.orElseSucceed(() => NO_META),
    );
    if (meta.reach === null) {
      return yield* conflict(
        "mod_no_release",
        `The latest version of ${repo} does not have Mindustry mod metadata, so Mindustry cannot load it.`,
      );
    }
    if (fitOf(build, meta.minGameVersion) === "too_new") {
      return yield* conflict(
        "mod_too_new",
        `The latest version of ${repo} needs game build ${meta.minGameVersion}, and this server runs ${build}.`,
      );
    }
    const ext: Downloaded["ext"] = /\.jar$/iu.test(url) ? "jar" : "zip";
    return {
      chunks,
      size,
      sha256,
      ext,
      release,
      listedVersion: listing.version,
    } satisfies Downloaded;
  });

  const record = (
    principal: Principal,
    unit: Ids.UnitId,
    place: Place,
    file: string,
    found: Downloaded,
    repo: string,
  ) =>
    place === null
      ? Effect.void
      : authorizer.run(principal, "files.write", { unit }, () =>
          WriteSql.use(
            (sql) =>
              sql`
              INSERT INTO mod_source (volume_id, path, sha256, repo, release, listed_version)
              VALUES (${place.volumeId}, ${`${place.path}/${file}`}, ${found.sha256}, ${repo},
                ${found.release}, ${found.listedVersion})
              ON CONFLICT (volume_id, path) DO UPDATE SET sha256 = excluded.sha256,
                repo = excluded.repo, release = excluded.release,
                listed_version = excluded.listed_version
            `,
          ).pipe(Effect.as({ result: undefined })),
        );

  const forget = (
    principal: Principal,
    unit: Ids.UnitId,
    place: Place,
    file: string,
    sha256: string,
  ) =>
    place === null
      ? Effect.void
      : authorizer.run(principal, "files.write", { unit }, () =>
          WriteSql.use(
            (sql) => sql`
              DELETE FROM mod_source
              WHERE volume_id = ${place.volumeId} AND path = ${`${place.path}/${file}`}
                AND sha256 = ${sha256}
            `,
          ).pipe(Effect.as({ result: undefined })),
        );

  const change = Effect.fn("Mods.change")(function* (
    principal: Principal,
    id: Ids.UnitId,
    request: Wire.ModChange,
  ) {
    yield* authorizer.vouch(principal, "files.write", { unit: id });
    const { mods } = yield* unitOf(principal, id);
    const { directory } = mods;
    const roots = yield* files.listRoots(principal, id);
    const place = placeOf(roots, directory);
    const path = (name: string) => `${directory}/${name}`;
    /** The source could not be written, though the file is in place. */
    const remembered = <E>(written: Effect.Effect<void, E>) =>
      written.pipe(
        Effect.as(null),
        Effect.orElseSucceed(() => "Alloco could not remember where this mod came from."),
      );
    let notice: string | null = null;
    if (request.action === "install") {
      const listing = yield* listingOf(request.repo);
      const current = yield* state(principal, id);
      const found = yield* resolve(listing, current.build);
      const file = `${listing.repo.replace("/", "-")}.${found.ext}`;
      const taken = current.rows.find(
        (row) => baseOf(row.entry.name).toLowerCase() === file.toLowerCase(),
      );
      if (taken !== undefined) {
        const by = taken.source === null ? "" : `, from github.com/${taken.source.repo}`;
        return yield* conflict(
          "already_exists",
          `${taken.entry.name} is already in the mods folder${by}. Remove it to install it again.`,
        );
      }
      yield* files.mkdir(principal, id, directory);
      yield* files.change(principal, id, writeOf(path(file), "absent", found));
      notice = yield* remembered(record(principal, id, place, file, found, listing.repo));
      const known = yield* sources.known;
      return yield* listOf(principal, id, known, notice);
    }
    const file = nameIn(roots, directory, request);
    if (file === null) {
      return yield* conflict(
        "stale_revision",
        "The mods folder is in another place now. Reload the list and try again.",
      );
    }
    const at = { volume: request.volumeId, path: path(file), expect: { sha256: request.sha256 } };
    if (request.action === "update") {
      const source = (yield* sourcesAt(place, [file])).find((row) => row.sha256 === request.sha256);
      if (source === undefined) {
        return yield* conflict(
          "mod_no_source",
          `Alloco does not know where ${file} came from, so it cannot download it again.`,
        );
      }
      const listing = yield* listingOf(source.repo);
      const build = yield* gameBuild(principal, id, directory);
      const found = yield* resolve(listing, build);
      if (!baseOf(file).toLowerCase().endsWith(`.${found.ext}`)) {
        return yield* conflict(
          "mod_no_release",
          `The latest release of ${source.repo} is a .${found.ext} file. Remove the mod and install it again.`,
        );
      }
      if (found.sha256 !== request.sha256) {
        yield* files.change(principal, id, {
          ...writeOf(at.path, at.expect, found),
          volume: at.volume,
        });
      }
      notice = yield* remembered(record(principal, id, place, baseOf(file), found, source.repo));
    } else if (request.action === "remove") {
      yield* files.change(principal, id, { op: "delete", ...at });
      yield* forget(principal, id, place, baseOf(file), request.sha256).pipe(Effect.ignore);
    } else {
      const on = !file.endsWith(OFF);
      if (on !== (request.action === "turnOn")) {
        const to = on ? `${file}${OFF}` : baseOf(file);
        yield* files.change(principal, id, { op: "rename", ...at, to: path(to) });
      }
    }
    const known = yield* sources.known;
    return yield* listOf(principal, id, known, notice);
  });

  const catalog = Effect.fn("Mods.catalog")(function* (
    principal: Principal,
    id: Ids.UnitId,
    query: string,
  ) {
    const { mods } = yield* unitOf(principal, id);
    const build = yield* gameBuild(principal, id, mods.directory);
    const words = query
      .toLowerCase()
      .split(/\s+/u)
      .filter((word) => word !== "");
    const all = yield* sources.listing;
    const matches = all
      .filter((mod) =>
        words.every((word) =>
          `${mod.repo} ${mod.name} ${mod.author ?? ""} ${mod.description}`
            .toLowerCase()
            .includes(word),
        ),
      )
      .toSorted((a, b) => b.stars - a.stars)
      .slice(0, 60);
    const result: Wire.ModCatalog = {
      build,
      mods: matches.map((mod) => ({
        repo: mod.repo,
        name: shown(mod.name) ?? mod.repo,
        author: shown(mod.author, 80),
        description: shown(mod.description, 300) ?? "",
        stars: Math.round(mod.stars),
        version: shown(mod.version, 40),
        minGameVersion: mod.minGameVersion,
        fit: fitOf(build, mod.minGameVersion),
        icon: mod.iconHash !== null,
      })),
    };
    return result;
  });

  const icon = Effect.fn("Mods.icon")(function* (
    principal: Principal,
    id: Ids.UnitId,
    repo: string,
  ) {
    yield* unitOf(principal, id);
    const listing = yield* listingOf(repo);
    if (listing.iconHash === null) return yield* NotFound.make({ resource: repo });
    const png = yield* sources.icon(listing.repo, listing.iconHash);
    if (Option.isNone(png)) return yield* NotFound.make({ resource: repo });
    return png.value;
  });

  return { list, catalog, checkUpdates, change, icon };
});

export const layer = Layer.effect(Mods, make);
