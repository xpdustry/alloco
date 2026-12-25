import { FileMode } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Str from "effect/String";

import { HostFsError, SymlinkRefused } from "./HostErrors.ts";
import type { DirMode, PathCheck } from "./HostResults.ts";

export type EntryType = "directory" | "symlink" | "file" | "other";

export type OpenResult<Dir> =
  | { readonly _tag: "directory"; readonly dir: Dir }
  | { readonly _tag: "missing" }
  | { readonly _tag: "symlink" }
  | { readonly _tag: "other" };

/** Pinned `O_DIRECTORY | O_NOFOLLOW` handle operations for race-free path traversal. */
export interface DirOps<Dir, E> {
  readonly openRoot: (root: string) => Effect.Effect<OpenResult<Dir>, E>;
  readonly openChild: (parent: Dir, segment: string) => Effect.Effect<OpenResult<Dir>, E>;
  readonly makeChildDir: (
    parent: Dir,
    segment: string,
    mode: DirMode,
  ) => Effect.Effect<"created" | "exists", E>;
  readonly closeDir: (dir: Dir) => Effect.Effect<void>;
}

const DEFAULT_DIRECTORY = FileMode.of({
  owner: { r: true, w: true, x: true },
  group: { r: true, x: true },
  other: { r: true, x: true },
});

const join = (base: string, segment: string) =>
  Str.endsWith("/")(base) ? `${base}${segment}` : `${base}/${segment}`;

interface VerifyOptions<Dir, E> {
  readonly createMissingDirs?: boolean;
  readonly dirMode?: DirMode;
  /** Invoked on each newly created directory via its open handle. */
  readonly onCreated?: (dir: Dir) => Effect.Effect<void, E>;
}

/** Splits `relPath` into safe segments, rejecting absolute paths, `..`, and NUL bytes (which truncate C strings in kernel syscalls). */
export const segmentsOf = (root: string, relPath: string) => {
  if (Str.includes("\0")(root) || Str.includes("\0")(relPath)) {
    return Effect.fail(
      HostFsError.make({
        operation: "verify path",
        path: join(root, relPath).replaceAll("\0", "\\0"),
        detail: "holds a NUL byte",
      }),
    );
  }
  const segments = Arr.filter(
    Str.split(relPath, "/"),
    (segment) => segment !== "" && segment !== ".",
  );
  return Str.startsWith("/")(relPath) || Arr.contains(segments, "..")
    ? Effect.fail(
        HostFsError.make({
          operation: "verify path",
          path: join(root, relPath),
          detail: "escapes its root",
        }),
      )
    : Effect.succeed(segments);
};

const notDirectory = (path: string) =>
  HostFsError.make({ operation: "verify path", path, detail: "not a directory" });

const refuseRoot = (root: string, result: Exclude<OpenResult<never>, { _tag: "directory" }>) => {
  if (result._tag === "symlink") return SymlinkRefused.make({ root, path: root });
  return result._tag === "missing"
    ? HostFsError.make({ operation: "verify path", path: root, detail: "root does not exist" })
    : notDirectory(root);
};

const createAndVerify = <Dir, E>(
  ops: DirOps<Dir, E>,
  root: string,
  options: VerifyOptions<Dir, E> | undefined,
) =>
  Effect.fn("Host.createAndVerifyDir")(function* (parent: Dir, segment: string, path: string) {
    const made = yield* ops.makeChildDir(parent, segment, options?.dirMode ?? DEFAULT_DIRECTORY);
    const verified = yield* ops.openChild(parent, segment);
    if (verified._tag === "directory") {
      const created = made === "created";
      if (created && options?.onCreated !== undefined) {
        yield* options
          .onCreated(verified.dir)
          .pipe(Effect.onError(() => ops.closeDir(verified.dir)));
      }
      return { _tag: "dir" as const, dir: verified.dir, created };
    }
    return yield* verified._tag === "symlink"
      ? SymlinkRefused.make({ root, path })
      : notDirectory(path);
  });

const descend = <Dir, E>(
  ops: DirOps<Dir, E>,
  root: string,
  options: VerifyOptions<Dir, E> | undefined,
) => {
  const create = createAndVerify(ops, root, options);
  return Effect.fn("Host.descendComponent")(function* (parent: Dir, segment: string, path: string) {
    const opened = yield* ops.openChild(parent, segment);
    if (opened._tag === "directory")
      return { _tag: "dir" as const, dir: opened.dir, created: false };
    if (opened._tag === "symlink") return yield* SymlinkRefused.make({ root, path });
    if (opened._tag === "other") return yield* notDirectory(path);
    if (options?.createMissingDirs !== true) return { _tag: "missing" as const };
    return yield* create(parent, segment, path);
  });
};

/** Traverses `relPath` under `root` via pinned directory handles, refusing symlinks even under concurrent renames. */
export const verify = <Dir, E>(ops: DirOps<Dir, E>) =>
  Effect.fn("Host.verifyNoSymlinkPath")(function* (
    root: string,
    relPath: string,
    options?: VerifyOptions<Dir, E>,
  ) {
    const segments = yield* segmentsOf(root, relPath);
    const openedRoot = yield* ops.openRoot(root);
    if (openedRoot._tag !== "directory") return yield* refuseRoot(root, openedRoot);

    const missing: Array<string> = [];
    const created: Array<string> = [];
    const step = descend(ops, root, options);
    let currentDir: Dir | undefined = openedRoot.dir;
    let currentPath = root;

    return yield* Effect.gen(function* () {
      for (let index = 0; index < segments.length; index += 1) {
        const segment = segments[index];
        if (segment === undefined || currentDir === undefined) break;
        currentPath = join(currentPath, segment);
        const outcome = yield* step(currentDir, segment, currentPath);
        if (outcome._tag === "missing") {
          missing.push(currentPath);
          for (const rest of segments.slice(index + 1)) {
            currentPath = join(currentPath, rest);
            missing.push(currentPath);
          }
          break;
        }
        const previous = currentDir;
        currentDir = outcome.dir;
        yield* ops.closeDir(previous);
        if (outcome.created) created.push(currentPath);
      }
      return { missing, created } satisfies PathCheck;
    }).pipe(
      Effect.ensuring(
        Effect.suspend(() => (currentDir === undefined ? Effect.void : ops.closeDir(currentDir))),
      ),
    );
  });
