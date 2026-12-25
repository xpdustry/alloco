import { Ids } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import { ReadDb } from "#store/ReadDb.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";

import { selectFiles, type ManagedFile } from "./ManagedFileRows.ts";
import * as Templates from "./Templates.ts";
import * as TemplateSources from "./TemplateSources.ts";
import type { TemplateInputs } from "./TemplateSources.ts";
import { isBelow } from "./VolumePaths.ts";

export const encoder = new TextEncoder();

const MountTargetRow = Schema.Struct({ target: Schema.String });

const mountTargetsOf = (unit: Ids.UnitId) =>
  ReadSql.use((sql) =>
    sql`
      SELECT m.target FROM mount m JOIN volume v ON v.id = m.volume_id AND v.deleted_at IS NULL
      WHERE m.unit_id = ${unit}
    `.pipe(Rows.all(MountTargetRow)),
  );

export const makeManagedFileRenders = Effect.gen(function* () {
  const readDb = yield* ReadDb;

  const sources = yield* TemplateSources.make;

  const filesOf = Effect.fn("ManagedFiles.filesOf")(function* (
    unit: Ids.UnitId,
    inVolume: boolean,
  ) {
    const [files, mounts] = yield* readDb.read(
      Effect.all([selectFiles(unit), mountTargetsOf(unit)], { concurrency: 1 }),
    );
    return Arr.filter(
      files,
      (file) =>
        Arr.some(mounts, ({ target }) => file.target === target || isBelow(file.target, target)) ===
        inVolume,
    );
  });

  const renderAll = Effect.fn("ManagedFiles.renderAll")(function* (
    unit: Ids.UnitId,
    files: ReadonlyArray<ManagedFile>,
    inputs: TemplateInputs,
  ) {
    if (files.length === 0) return [];
    // Secrets are decrypted only for a unit whose files fill something in.
    const reveal = Arr.some(files, (file) => Templates.fillsValues(file.content));
    const templates = yield* sources.load(unit, inputs, reveal);
    return yield* Effect.forEach(
      files,
      Effect.fnUntraced(function* (file) {
        const rendered = yield* Effect.fromResult(Templates.renderForHost(file.content, templates));
        const content = encoder.encode(Redacted.value(rendered.content));
        return { file, content, containsSecret: rendered.containsSecret };
      }),
      { concurrency: 1 },
    );
  });

  return { sources, filesOf, renderAll };
});

export type ManagedFileRenders = Effect.Success<typeof makeManagedFileRenders>;
