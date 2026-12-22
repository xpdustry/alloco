import { FileMode, Access, Ids, Runtime } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { SqlClient } from "effect/sql";
import * as Str from "effect/String";

import {
  Authorizer,
  type Need,
  type ReadFailure,
  type RunFailure,
  type Seen,
} from "#access/Authorizer.ts";
import type { Forbidden } from "#access/Errors.ts";
import type { Principal } from "#access/PrincipalLoader.ts";
import * as Environment from "#catalog/Environment.ts";
import { Host } from "#host/Host.ts";
import { type StoreFailure, type NotFound, Conflict } from "#store/Errors.ts";
import { ReadDb } from "#store/ReadDb.ts";
import * as Rows from "#store/Rows.ts";
import { inReserved } from "#worker/contained/Leftovers.ts";

import { KeyPatchError, type TemplateError } from "./Errors.ts";
import * as PathAccess from "./files/PathAccess.ts";
import * as Patch from "./Patch.ts";
import * as Codec from "./patch/Codec.ts";
import { isNormalizedTarget } from "./Paths.ts";
import * as Templates from "./Templates.ts";
import { MAX_MANAGED_FILE_BYTES } from "./Templates.ts";
import * as TemplateSources from "./TemplateSources.ts";
import type { TemplateInputs } from "./TemplateSources.ts";
import { projectNeeds, readUnitConfig, unitChanged, unitOfScope } from "./UnitConfigAccess.ts";
import { locate, type VolumePath } from "./VolumeMounts.ts";
import { ownershipIn } from "./VolumeOwnership.ts";
import { fetchVolume, remapOffsetOf } from "./VolumeRows.ts";
import { VolumeWrites } from "./VolumeWrites.ts";

const RESERVED = "This name is reserved for alloco. Choose another path.";

const NEW_FILE = FileMode.of({
  owner: { r: true, w: true },
  group: { r: true },
  other: { r: true },
});

const Scalar = Schema.Union([Schema.String, Schema.Finite, Schema.Boolean]);

const StoredEntry = Schema.Struct({ key: Schema.String, value: Scalar });
const Entries = StoredEntry.pipe(Schema.Array, Schema.fromJsonString);
const encodeEntries = Schema.encodeEffect(Entries);

interface KeyPatch {
  readonly unitId: Ids.UnitId;
  readonly target: string;
  readonly format: Codec.Format;
  readonly entries: ReadonlyArray<Patch.PatchEntry>;
  readonly revision: number;
  readonly createdAt: DateTime.Utc;
}

interface KeyPatchSet {
  readonly target: string;
  readonly format: Codec.Format;
  readonly entries: ReadonlyArray<Patch.PatchEntry>;
  /** Optimistic concurrency revision; `null` requires creating a new patch. */
  readonly revision?: number | null | undefined;
}

interface ApplyWarning {
  readonly target: string;
  /** `null` when the entire file failed to patch. */
  readonly key: string | null;
  readonly reason: string;
}

interface ApplyReport {
  readonly files: ReadonlyArray<{
    readonly target: string;
    readonly applied: ReadonlyArray<string>;
    readonly written: boolean;
  }>;
  readonly warnings: ReadonlyArray<ApplyWarning>;
}

type SetFailure = Conflict | KeyPatchError | TemplateError;

interface Shape {
  readonly list: (
    principal: Principal,
    unit: Ids.UnitId,
  ) => Effect.Effect<Seen<ReadonlyArray<KeyPatch>>, ReadFailure<Forbidden | NotFound>>;
  /** Creates or replaces the unit's key patch for one file. Rejects secrets because volume backups include patched files. */
  readonly set: (
    principal: Principal,
    unit: Ids.UnitId,
    input: KeyPatchSet,
  ) => Effect.Effect<KeyPatch, RunFailure<SetFailure>>;
  readonly delete: (
    principal: Principal,
    unit: Ids.UnitId,
    target: string,
    revision?: number,
  ) => Effect.Effect<void, RunFailure<KeyPatchError | Conflict>>;
  /**
   * Applies all managed key patches before a unit starts, preserving file formatting. Never blocks
   * startup; unpatchable files or keys return as warnings.
   */
  readonly apply: (
    unit: Ids.UnitId,
    inputs: TemplateInputs,
  ) => Effect.Effect<ApplyReport, StoreFailure>;
}

export class KeyPatches extends Context.Service<KeyPatches, Shape>()("alloco/storage/KeyPatches") {}

const PatchRow = Schema.Struct({
  unit_id: Ids.UnitId,
  target: Schema.String,
  format: Runtime.PatchFormat,
  entries_json: Entries,
  revision: Schema.Int,
  created_at: Schema.Int,
});
type PatchRow = typeof PatchRow.Type;

const patchOf = (row: PatchRow): KeyPatch => ({
  unitId: row.unit_id,
  target: row.target,
  format: row.format,
  entries: row.entries_json,
  revision: row.revision,
  createdAt: DateTime.makeUnsafe(row.created_at),
});

const selectRows = (unit: Ids.UnitId) =>
  SqlClient.SqlClient.use((sql) =>
    sql`
      SELECT unit_id, target, format, entries_json, revision, created_at FROM key_patch
      WHERE unit_id = ${unit} ORDER BY target
    `.pipe(Rows.all(PatchRow)),
  );

const findRow = (unit: Ids.UnitId, target: string) =>
  SqlClient.SqlClient.use((sql) =>
    sql`
      SELECT unit_id, target, format, entries_json, revision, created_at FROM key_patch
      WHERE unit_id = ${unit} AND target = ${target}
    `.pipe(Rows.oneOption(PatchRow)),
  );

const fetchRow = (unit: Ids.UnitId, target: string) =>
  Effect.flatMap(
    findRow(unit, target),
    Option.match({
      onNone: () =>
        KeyPatchError.make({ target, key: "", detail: "No keys are managed in this file." }),
      onSome: Effect.succeed,
    }),
  );

const isTemplated = (value: Codec.Scalar): value is string =>
  typeof value === "string" && Str.includes("{{")(value);

const checkEntry = Effect.fn("KeyPatches.checkEntry")(function* (
  target: string,
  entry: Patch.PatchEntry,
  secrets: ReadonlySet<string>,
) {
  const refuse = (detail: string) => KeyPatchError.make({ target, key: entry.key, detail });
  if (Str.trim(entry.key) === "") return yield* refuse("Enter a key name.");
  if (typeof entry.value === "number" && !Number.isFinite(entry.value)) {
    return yield* refuse("Use a finite number.");
  }
  if (!isTemplated(entry.value)) return;
  const names = yield* Effect.fromResult(Templates.namesOf(entry.value));
  const secret = Arr.findFirst(names, (name) => secrets.has(name));
  if (Option.isSome(secret)) {
    return yield* refuse(
      `{{${secret.value}}} is a secret. Use a managed file instead to exclude it from volume backups.`,
    );
  }
});

const checkEntries = Effect.fn("KeyPatches.checkEntries")(function* (
  input: KeyPatchSet,
  secrets: ReadonlySet<string>,
) {
  const { target } = input;
  const refuse = (detail: string) => KeyPatchError.make({ target, key: "", detail });
  if (!isNormalizedTarget(target)) return yield* refuse("Use an absolute, normalized file path.");
  if (input.entries.length === 0) return yield* refuse("Add at least one key.");
  const keys = Arr.map(input.entries, (entry) => entry.key);
  if (Arr.dedupe(keys).length !== keys.length)
    return yield* refuse("Each key must have a unique name.");
  yield* Effect.forEach(input.entries, (entry) => checkEntry(target, entry, secrets), {
    concurrency: 1,
    discard: true,
  });
});

/** What setting `input` on `unit` takes: a value naming a project variable takes the project's too. */
const needsOf = Effect.fn("KeyPatches.needsOf")(function* (unit: Ids.UnitId, input: KeyPatchSet) {
  const edits: Need<"config.write" | "config.read" | "secret.reveal"> = {
    action: "config.write",
    targets: { scope: Access.unitScope(unit) },
  };
  // A value that does not parse is refused as one, once the call is allowed.
  const names = Arr.flatMap(input.entries, ({ value }) =>
    isTemplated(value)
      ? Result.getOrElse(Templates.namesOf(value), (): ReadonlyArray<string> => [])
      : [],
  );
  if (names.length === 0) return Arr.of(edits);
  const { project } = yield* Environment.read(unit);
  return Arr.make(edits, ...(yield* projectNeeds(unit, project, names)));
});

const decodeText = (bytes: Uint8Array) =>
  Effect.try({
    try: () => new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    catch: () => "the file is not UTF-8 text",
  });

export interface Options {
  /** Engine `userns-remap` offset applied to host IDs of newly created key-patch files. */
  readonly usernsRemapOffset?: number;
}

const make = Effect.fn("KeyPatches.make")(function* (options: Options = {}) {
  const authorizer = yield* Authorizer;
  const readDb = yield* ReadDb;
  const host = yield* Host;
  const sources = yield* TemplateSources.make;
  const remapOffset = yield* remapOffsetOf(options.usernsRemapOffset);
  const access = yield* PathAccess.make(options.usernsRemapOffset);
  const writes = yield* VolumeWrites;

  const list: Shape["list"] = (principal, unit) =>
    readUnitConfig(authorizer, principal, unit, Effect.map(selectRows(unit), Arr.map(patchOf)));

  const set: Shape["set"] = (principal, unit, input) =>
    authorizer.runNeeding(
      principal,
      () => needsOf(unit, input),
      Effect.fn("KeyPatches.set")(function* (proof) {
        const sql = yield* SqlClient.SqlClient;
        const owner = yield* unitOfScope(proof.targets.scope);
        const secrets = yield* sources.secretsOf(owner);
        yield* checkEntries(input, secrets);
        const placed = yield* locate(readDb, owner, input.target);
        if (Option.isSome(placed) && inReserved(placed.value.relPath)) {
          return yield* Conflict.make({
            code: "key_patch_conflict",
            detail: `${input.target}: ${RESERVED}`,
          });
        }
        const files = yield* sql`
          SELECT count(*) AS count FROM managed_file WHERE unit_id = ${owner} AND target = ${input.target}
        `.pipe(Rows.count);
        if (files > 0) {
          return yield* Conflict.make({
            code: "key_patch_conflict",
            detail: `${input.target}: ${"This is a managed file. Edit its contents instead."}`,
          });
        }
        const existing = yield* sql`
          SELECT count(*) AS count FROM key_patch WHERE unit_id = ${owner} AND target = ${input.target}
        `.pipe(Rows.count);
        const now = yield* Clock.currentTimeMillis;
        const entries = yield* Effect.orDie(
          encodeEntries(
            Arr.map(input.entries, (entry) => ({ key: entry.key, value: entry.value })),
          ),
        );
        if (existing > 0) {
          const current = yield* fetchRow(owner, input.target);
          if (input.revision === null) {
            return yield* Conflict.make({
              code: "key_patch_conflict",
              detail: `${input.target}: Managed keys were added (revision ${current.revision}). Reload before editing.`,
            });
          }
          if (input.revision !== undefined && input.revision !== current.revision) {
            return yield* Conflict.make({
              code: "key_patch_conflict",
              detail: `${input.target}: ${`Managed keys changed (revision ${current.revision}, requested ${input.revision}). Reload and retry.`}`,
            });
          }
          yield* sql`
            UPDATE key_patch SET format = ${input.format}, entries_json = ${entries},
              revision = revision + 1, updated_at = ${now}
            WHERE unit_id = ${owner} AND target = ${input.target}
          `;
        } else {
          if (typeof input.revision === "number") {
            return yield* Conflict.make({
              code: "key_patch_conflict",
              detail: `${input.target}: Managed keys were removed since revision ${input.revision}. Reload before adding them again.`,
            });
          }
          yield* sql`
            INSERT INTO key_patch (unit_id, target, format, entries_json, created_at, updated_at)
            VALUES (${owner}, ${input.target}, ${input.format}, ${entries}, ${now}, ${now})
          `;
        }
        const saved = yield* fetchRow(owner, input.target);
        return {
          result: patchOf(saved),
          events: [unitChanged(owner, now)],
        };
      }),
    );

  const remove: Shape["delete"] = (principal, unit, target, revision) =>
    authorizer.run(
      principal,
      "config.write",
      { scope: Access.unitScope(unit) },
      Effect.fn("KeyPatches.delete")(function* (proof) {
        const sql = yield* SqlClient.SqlClient;
        const owner = yield* unitOfScope(proof.targets.scope);
        const current = yield* fetchRow(owner, target);
        if (revision !== undefined && revision !== current.revision) {
          return yield* Conflict.make({
            code: "key_patch_conflict",
            detail: `${target}: The managed keys are at revision ${current.revision}, not ${revision}.`,
          });
        }
        yield* sql`DELETE FROM key_patch WHERE unit_id = ${owner} AND target = ${target}`;
        const now = yield* Clock.currentTimeMillis;
        return { result: undefined, events: [unitChanged(owner, now)] };
      }),
    );

  const desiredOf = (
    row: PatchRow,
    templates: Templates.TemplateContext,
  ): {
    readonly entries: ReadonlyArray<Patch.PatchEntry>;
    readonly warnings: ReadonlyArray<ApplyWarning>;
  } => {
    const entries: Array<Patch.PatchEntry> = [];
    const warnings: Array<ApplyWarning> = [];
    for (const entry of row.entries_json) {
      if (!isTemplated(entry.value)) {
        entries.push({ key: entry.key, value: entry.value });
        continue;
      }
      const rendered = Templates.renderForHost(entry.value, templates);
      if (Result.isFailure(rendered)) {
        warnings.push({ target: row.target, key: entry.key, reason: rendered.failure.message });
      } else if (rendered.success.containsSecret) {
        warnings.push({
          target: row.target,
          key: entry.key,
          reason: "secrets are refused in managed keys",
        });
      } else {
        entries.push({ key: entry.key, value: Redacted.value(rendered.success.content) });
      }
    }
    return { entries, warnings };
  };

  const locateTarget = Effect.fn("KeyPatches.locateTarget")(function* (
    unit: Ids.UnitId,
    target: string,
  ) {
    const located = yield* locate(readDb, unit, target);
    if (Option.isNone(located)) return Result.fail("the file is not inside a mounted volume");
    if (located.value.readOnly) return Result.fail("the target is on a read-only mount");
    if (inReserved(located.value.relPath)) return Result.fail(RESERVED);
    return Result.succeed(located.value);
  });

  /**
   * Reads the file without following symlinks, applies patches, and writes back under the volume's
   * serial lock if changed. File/quota errors become warnings; only store errors fail.
   */
  const patchFile = Effect.fn("KeyPatches.patchFile")(function* (
    located: VolumePath,
    row: PatchRow,
    entries: ReadonlyArray<Patch.PatchEntry>,
  ) {
    const { directory, relPath, owner } = located;
    const read = yield* host.readFile(directory, relPath, { maxBytes: MAX_MANAGED_FILE_BYTES });
    const text = Option.isNone(read) ? "" : yield* decodeText(read.value.content);
    const patched = Patch.patch(row.format, text, entries);
    if (patched.text === text) return { patched, written: false };
    const content = new TextEncoder().encode(patched.text);
    const volume = yield* readDb.read(fetchVolume(located.volumeId));
    const replaced = Option.match(read, { onNone: () => 0, onSome: ({ info }) => info.size });
    yield* access.checkRoom(volume, content.length, replaced, Option.isSome(read) ? 0 : 1);
    const ownership = ownershipIn(located, owner, remapOffset);
    yield* access.capped(
      volume,
      content.length,
      host.writeFileAt(
        directory,
        relPath,
        content,
        ownership.file(NEW_FILE, Option.getOrUndefined(Option.map(read, ({ info }) => info))),
      ),
    );
    yield* host.invalidateDiskUsageCache(directory);
    return { patched, written: true };
  });

  const applyOne = Effect.fn("KeyPatches.applyOne")(function* (
    unit: Ids.UnitId,
    row: PatchRow,
    templates: Templates.TemplateContext,
  ) {
    const desired = desiredOf(row, templates);
    const unwritten = (reason: string) => ({
      file: { target: row.target, applied: [], written: false },
      warnings: [...desired.warnings, { target: row.target, key: null, reason }],
    });
    const located = yield* locateTarget(unit, row.target);
    if (Result.isFailure(located)) return unwritten(located.failure);
    const outcome = yield* Effect.result(
      writes
        .serialize(located.success.volumeId, patchFile(located.success, row, desired.entries))
        .pipe(Effect.mapError((error) => (typeof error === "string" ? error : error.message))),
    );
    if (Result.isFailure(outcome)) return unwritten(outcome.failure);
    const { patched, written } = outcome.success;
    const warnings = [
      ...desired.warnings,
      ...Arr.map(patched.warnings, (warning) => ({
        target: row.target,
        key: warning.key,
        reason: warning.reason,
      })),
    ];
    return { file: { target: row.target, applied: patched.applied, written }, warnings };
  });

  const templatesFor = (unit: Ids.UnitId, inputs: TemplateInputs) =>
    sources.load(unit, inputs, false).pipe(
      Effect.catchTags({
        SecretNotFound: Effect.die,
        SecretDecryptError: Effect.die,
      }),
    );

  const apply: Shape["apply"] = Effect.fn("KeyPatches.apply")(function* (unit, inputs) {
    const rows = yield* readDb.read(selectRows(unit));
    if (rows.length === 0) return { files: [], warnings: [] };
    const templates = yield* templatesFor(unit, inputs);
    const outcomes = yield* Effect.forEach(rows, (row) => applyOne(unit, row, templates), {
      concurrency: 1,
    });
    return {
      files: Arr.map(outcomes, (outcome) => outcome.file),
      warnings: Arr.flatMap(outcomes, (outcome) => outcome.warnings),
    };
  });

  return KeyPatches.of({ list, set, delete: remove, apply });
});

export const layer = (options: Options = {}) => Layer.effect(KeyPatches, make(options));
