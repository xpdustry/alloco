import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";

import * as JsonFile from "./JsonFile.ts";

/** Where containerd writes the output of a container that restarts without alloco. */
export const outputOf = (engineDir: string, id: string) => `${engineDir}/logs/${id}/output.log`;

/** The lines of `text` with their line breaks, or its last `tail` ones. */
export const linesOf = (text: string, tail?: number) => {
  const lines = text.split(/(?<=\n)/u);
  return tail === undefined ? lines : Arr.takeRight(lines, tail);
};

export const olderOf = (path: string) => `${path}.1`;

/**
 * Moves a log past `limit` to `<path>.1` and empties it in place. The shim keeps the file open for
 * appending, so its next write lands at the start.
 */
export const bound = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  path: string,
  limit: number,
) {
  const size = yield* fs.stat(path).pipe(
    Effect.map((info) => Number(info.size)),
    JsonFile.orWhenMissing(0),
  );
  if (size <= limit) return;
  yield* fs.copyFile(path, olderOf(path));
  yield* fs.truncate(path);
});
