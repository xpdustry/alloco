import { Bytes } from "@alloco/contract/pure";

import type { Schemas } from "../api/client.ts";
import { DataSize } from "../ui/DataSize.tsx";

type Backup = Schemas["Backup"];

/**
 * What the archives behind `rows` take. An expired transfer and a backup being deleted take their
 * room until the node has removed the archive, and their row goes with it. A failed backup kept no
 * archive and a missing one lost it. A running one has no final size: an upload only declares its own.
 */
const storedOf = (rows: ReadonlyArray<Backup>) => {
  const sizes: Record<Backup["destination"]["kind"], number | null> = { local: null, s3: null };
  let unknown = 0;
  for (const { state, sizeBytes, destination } of rows) {
    if (state === "failed" || state === "missing") continue;
    if (state === "running" || sizeBytes === null) unknown += 1;
    else sizes[destination.kind] = (sizes[destination.kind] ?? 0) + sizeBytes;
  }
  return { ...sizes, unknown };
};

const unknownText = (count: number) =>
  `${count} ${count === 1 ? "archive" : "archives"} of unknown size`;

/** Bytes on the node's own disk and in a bucket are paid for apart, so both are named. */
export function StorageTotal({ rows }: { readonly rows: ReadonlyArray<Backup> }) {
  const { local, s3, unknown } = storedOf(rows);
  if (local === null && s3 === null)
    return unknown === 0 ? "No archives stored" : unknownText(unknown);
  return (
    <>
      <DataSize bytes={(local ?? 0) + (s3 ?? 0)} />
      {local !== null && s3 !== null
        ? ` stored: ${Bytes.format(local)} on this node, ${Bytes.format(s3)} on S3`
        : local === null
          ? " on S3"
          : " on this node"}
      {unknown === 0 ? null : `, plus ${unknownText(unknown)}`}
    </>
  );
}
