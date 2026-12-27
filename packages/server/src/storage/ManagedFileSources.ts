import { FileMode, Ids } from "@alloco/contract";
import type { Mount } from "@alloco/runtime/engine/EngineTypes.ts";
import { Host } from "@alloco/runtime/host/Host.ts";
import {
  type ContainerGid,
  type ContainerUid,
  HOST_ROOT_UID,
  HOST_ROOT_GID,
  diskUid,
  diskGid,
} from "@alloco/runtime/host/Ownership.ts";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Str from "effect/String";

import { ReadDb } from "#store/ReadDb.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { Conflict, NotFound } from "#store/StoreErrors.ts";

import { modeOf } from "./ManagedFileModes.ts";
import type { ManagedFileRenders } from "./ManagedFileRenders.ts";
import { type ManagedFile, selectFiles } from "./ManagedFileRows.ts";
import type { ManagedFiles } from "./ManagedFiles.ts";

const ROOT_ONLY_DIR = FileMode.of({ owner: { r: true, w: true, x: true } });

/** The user the unit's container runs as. */
export interface UnitUser {
  readonly uid: ContainerUid;
  readonly gid: ContainerGid;
}

export interface Materialized {
  readonly fileId: Ids.ManagedFileId;
  readonly mount: Extract<Mount, { readonly type: "file" }>;
  readonly containsSecret: boolean;
}

type Shape = ManagedFiles["Service"];

interface ManagedFileSourcesDependencies {
  readonly managedDir: string;
  readonly filesOf: ManagedFileRenders["filesOf"];
  readonly renderAll: ManagedFileRenders["renderAll"];
}

export const makeManagedFileSources = Effect.fnUntraced(function* ({
  managedDir,
  filesOf,
  renderAll,
}: ManagedFileSourcesDependencies) {
  const host = yield* Host;
  const readDb = yield* ReadDb;

  const rootOnly = { uid: HOST_ROOT_UID, gid: HOST_ROOT_GID, mode: ROOT_ONLY_DIR };

  // Before any server starts: a file written while the directory is replaced would be lost.
  const programs = yield* host
    .ensureVolumeDir(managedDir, rootOnly)
    .pipe(Effect.andThen(host.allowPrograms(managedDir)), Effect.result);
  if (Result.isFailure(programs)) {
    yield* Effect.logWarning("programs cannot run from managed files", programs.failure);
  }

  const unitDir = (unit: Ids.UnitId) => `${managedDir}/${unit}`;

  const sourceOf = (file: ManagedFile) => `${unitDir(file.unitId)}/${file.id}`;

  const pruneSources: Shape["pruneSources"] = Effect.fn("ManagedFiles.pruneSources")(
    function* (unit, bound) {
      const own = `${unitDir(unit)}/`;
      const kept = new Set<string>(
        Arr.filterMap(bound, (source) =>
          Str.startsWith(own)(source) ? Result.succeed(source.slice(own.length)) : Result.failVoid,
        ),
      );
      // The directory holds at most one source per file any container of the unit has bound.
      const listed = yield* host.listDir(managedDir, unit, { limit: Number.MAX_SAFE_INTEGER });
      if (listed._tag !== "listed") return;
      for (const entry of listed.entries) {
        if (!kept.has(entry.name)) yield* host.removePath(managedDir, `${unit}/${entry.name}`);
      }
    },
  );

  const removeSources: Shape["removeSources"] = (unit) =>
    Effect.asVoid(host.removeTreeAt(managedDir, unit));

  const hasContainer = (unit: Ids.UnitId) =>
    readDb
      .read(
        ReadSql.use((sql) =>
          sql`
            SELECT count(*) AS count FROM unit
            WHERE id = ${unit} AND deleted_at IS NULL AND applied_container_id IS NOT NULL
          `.pipe(Rows.count),
        ),
      )
      .pipe(Effect.map((count) => count > 0));

  const materialize: Shape["materialize"] = Effect.fn("ManagedFiles.materialize")(
    function* (unit, inputs, user) {
      const files = yield* filesOf(unit, false);
      if (files.length === 0) return [];
      const rendered = yield* renderAll(unit, files, inputs);
      yield* host.ensureVolumeDir(managedDir, rootOnly);
      const secret = Arr.findFirst(rendered, (each) => each.containsSecret);
      if (Option.isSome(secret) && !(yield* host.inMemory(managedDir))) {
        return yield* Conflict.make({
          code: "unit_not_startable",
          detail: `${secret.value.file.target} holds a secret, and this node keeps managed files on a disk at ${managedDir}. Mount the managed directory on tmpfs.`,
        });
      }
      const program = Arr.findFirst(files, (file) => file.executable);
      if (Option.isSome(program) && Result.isFailure(programs)) {
        return yield* Conflict.make({
          code: "unit_not_startable",
          detail: `${program.value.target} is executable, and this node cannot run programs from ${managedDir}: ${programs.failure.message}. Fix that, then restart alloco.`,
        });
      }
      yield* host.ensureVolumeDir(unitDir(unit), rootOnly);
      return yield* Effect.forEach(
        rendered,
        Effect.fnUntraced(function* ({ file, content, containsSecret }) {
          const mode = modeOf(file.executable, containsSecret);
          const write = containsSecret
            ? { mode, uid: diskUid(user.uid), gid: diskGid(user.gid) }
            : { mode, uid: HOST_ROOT_UID, gid: HOST_ROOT_GID };
          yield* host.writeFileAt(managedDir, `${unit}/${file.id}`, content, write);
          const source = sourceOf(file);
          const materialized: Materialized = {
            fileId: file.id,
            mount: { type: "file", source, target: file.target },
            containsSecret,
          };
          return materialized;
        }),
        { concurrency: 1 },
      );
    },
  );

  const ownsSource = (unit: Ids.UnitId, source: string) =>
    Str.startsWith(`${unitDir(unit)}/`)(source);

  const verifySources: Shape["verifySources"] = Effect.fn("ManagedFiles.verifySources")(
    function* (unit, mounted) {
      const own = `${unitDir(unit)}/`;
      for (const source of mounted ?? []) {
        if (!ownsSource(unit, source)) return yield* NotFound.make({ resource: source });
      }
      const names =
        mounted === undefined
          ? yield* readDb.read(
              Effect.map(
                selectFiles(unit),
                Arr.map((file): string => file.id),
              ),
            )
          : Arr.map(mounted, (source) => source.slice(own.length));
      for (const name of names) {
        const found = yield* host.statPath(managedDir, `${unit}/${name}`);
        if (Option.isNone(found) || found.value.type !== "file") {
          return yield* NotFound.make({ resource: `${own}${name}` });
        }
      }
    },
  );

  return {
    hasContainer,
    pruneSources,
    sourceOf,
    materialize,
    ownsSource,
    verifySources,
    removeSources,
  };
});

export type ManagedFileSources = Effect.Success<ReturnType<typeof makeManagedFileSources>>;
