import { Ids } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { NotFound } from "#store/StoreErrors.ts";

import { utf8Length } from "./Templates.ts";

/** Files above this size are badged as large in the panel. */
const LARGE_BYTES = 1024 * 1024;

export interface ManagedFile {
  readonly id: Ids.ManagedFileId;
  readonly unitId: Ids.UnitId;
  readonly target: string;
  readonly executable: boolean;
  /** The template, never the rendering, so it never contains secret values. */
  readonly content: string;
  readonly bytes: number;
  readonly large: boolean;
  readonly revision: number;
  readonly createdAt: DateTime.Utc;
}

const FileRow = Schema.Struct({
  id: Ids.ManagedFileId,
  unit_id: Ids.UnitId,
  target: Schema.String,
  executable: Schema.Literals([0, 1]),
  content: Schema.String,
  revision: Schema.Int,
  created_at: Schema.Int,
});

const fileOf = (row: typeof FileRow.Type): ManagedFile => {
  const bytes = utf8Length(row.content);
  return {
    id: row.id,
    unitId: row.unit_id,
    target: row.target,
    executable: row.executable === 1,
    content: row.content,
    bytes,
    large: bytes > LARGE_BYTES,
    revision: row.revision,
    createdAt: DateTime.makeUnsafe(row.created_at),
  };
};

export const selectFiles = (unit: Ids.UnitId) =>
  ReadSql.use((sql) =>
    sql`
      SELECT id, unit_id, target, executable, content, revision, created_at
      FROM managed_file WHERE unit_id = ${unit} AND kind = 'text' ORDER BY target
    `.pipe(Rows.all(FileRow), Effect.map(Arr.map(fileOf))),
  );

export const fetchFile = (unit: Ids.UnitId, file: Ids.ManagedFileId) =>
  ReadSql.use((sql) =>
    sql`
      SELECT id, unit_id, target, executable, content, revision, created_at
      FROM managed_file WHERE id = ${file} AND unit_id = ${unit} AND kind = 'text'
    `.pipe(
      Rows.oneOr(FileRow, () => NotFound.make({ resource: file })),
      Effect.map(fileOf),
    ),
  );
