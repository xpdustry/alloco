/** Single keys alloco sets before each start in config files a server otherwise owns. */
import { Ids, Runtime } from "@alloco/contract";
import { Host } from "@alloco/runtime/host/Host.ts";
import { inReserved } from "@alloco/worker/Leftovers.ts";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { Authorizer } from "#access/Authorizer.ts";
import type { Principal } from "#access/PrincipalLoader.ts";
import * as Environment from "#catalog/Environment.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { Secrets } from "#store/Secrets.ts";
import { Conflict } from "#store/StoreErrors.ts";
import { WriteSql } from "#store/WriteSql.ts";

import * as PathAccess from "./files/PathAccess.ts";
import * as Engine from "./KeyPatchEngine.ts";
import { KeyPatchError } from "./StorageErrors.ts";
import * as Templates from "./Templates.ts";
import { projectNeeds, readUnitConfig, runUnitConfig, unitChanged } from "./UnitConfigAccess.ts";
import { isNormalizedTarget } from "./VolumePaths.ts";
import { VolumeWrites } from "./VolumeWrites.ts";

const Entries = Schema.fromJsonString(Runtime.KeyPatch.fields.entries);
const encodeEntries = Schema.encodeEffect(Entries);

const PatchRow = Schema.Struct({
  ...Runtime.KeyPatch.fields,
  entries: Entries,
  createdAt: Schema.DateTimeUtcFromMillis,
});

const selectPatches = (unit: Ids.UnitId) =>
  ReadSql.use((sql) =>
    sql`
      SELECT unit_id AS "unitId", target, format, entries_json AS entries, revision,
        created_at AS "createdAt"
      FROM key_patch WHERE unit_id = ${unit} ORDER BY target
    `.pipe(Rows.all(PatchRow)),
  );

const findPatch = (unit: Ids.UnitId, target: string) =>
  Effect.map(selectPatches(unit), (patches) => patches.find((patch) => patch.target === target));

const isTemplated = (value: Runtime.PatchScalar): value is string =>
  typeof value === "string" && value.includes("{{");

const conflict = (target: string, detail: string) =>
  Conflict.make({ code: "key_patch_conflict", detail: `${target}: ${detail}` });

const changed = (target: string) =>
  conflict(target, "Its managed keys changed since you loaded them. Reload and try again.");

interface Input extends Omit<Runtime.KeyPatchSet, "revision"> {
  /** `null` only creates; left out, it writes over any revision. */
  readonly revision?: number | null | undefined;
}

const checkEntries = Effect.fn("KeyPatches.checkEntries")(function* (
  { entries, target }: Input,
  secrets: ReadonlyArray<string>,
) {
  const refuse = (detail: string, key = "") => KeyPatchError.make({ target, key, detail });
  if (!isNormalizedTarget(target)) return yield* refuse("Use an absolute, normalized file path.");
  if (entries.length === 0) return yield* refuse("Add at least one key.");
  if (new Set(Arr.map(entries, ({ key }) => key)).size < entries.length) {
    return yield* refuse("Each key must have a unique name.");
  }
  for (const { key, value } of entries) {
    if (key.trim() === "") return yield* refuse("Enter a key name.", key);
    if (!isTemplated(value)) continue;
    const names = yield* Effect.fromResult(Templates.namesOf(value));
    const secret = names.find((name) => secrets.includes(name));
    // A patched file is the server's own, so backups contain it.
    if (secret !== undefined) {
      return yield* refuse(
        `{{${secret}}} is a secret. Use a managed file instead to exclude it from volume backups.`,
        key,
      );
    }
  }
});

const checkTarget = Effect.fn("KeyPatches.checkTarget")(function* (
  unit: Ids.UnitId,
  target: string,
) {
  const sql = yield* ReadSql;
  const mounts = yield* sql`
    SELECT substr(${target}, length(target) + 2) AS "relPath" FROM mount
    WHERE unit_id = ${unit} AND substr(${target}, 1, length(target) + 1) = target || '/'
  `.pipe(Rows.all(Schema.Struct({ relPath: Schema.String })));
  if (mounts.some(({ relPath }) => inReserved(relPath))) {
    return yield* conflict(target, "This name is reserved for alloco. Choose another path.");
  }
  const files = yield* sql`
    SELECT count(*) AS count FROM managed_file WHERE unit_id = ${unit} AND target = ${target}
  `.pipe(Rows.count);
  if (files > 0) {
    return yield* conflict(target, "This is a managed file. Edit its contents instead.");
  }
});

export const KeyPatches = Effect.gen(function* () {
  const authorizer = yield* Authorizer;
  const readDb = yield* ReadDb;
  const host = yield* Host;
  const access = yield* PathAccess.make;
  const writes = yield* VolumeWrites;
  const secrets = yield* Secrets;

  const list = (principal: Principal, unit: Ids.UnitId) =>
    readUnitConfig(authorizer, principal, unit, selectPatches(unit));

  const set = (principal: Principal, id: Ids.UnitId, input: Input) =>
    runUnitConfig(
      authorizer,
      principal,
      id,
      Effect.fn("KeyPatches.set")(function* (unit) {
        const sql = yield* WriteSql;
        const { format, revision, target } = input;
        const environment = yield* Environment.read(unit);
        const variables = Environment.effective(environment);
        const secretNames = Arr.map(Environment.secretsOf(variables), ({ key }) => key);
        yield* checkEntries(input, secretNames);
        yield* checkTarget(unit, target);
        const current = yield* findPatch(unit, target);
        if (revision !== undefined && revision !== (current?.revision ?? null)) {
          return yield* changed(target);
        }
        const entries = yield* Effect.orDie(encodeEntries(input.entries));
        const now = yield* Clock.currentTimeMillis;
        yield* sql`
          INSERT INTO key_patch (unit_id, target, format, entries_json, created_at, updated_at)
          VALUES (${unit}, ${target}, ${format}, ${entries}, ${now}, ${now})
          ON CONFLICT (unit_id, target) DO UPDATE SET format = excluded.format,
            entries_json = excluded.entries_json, revision = revision + 1,
            updated_at = excluded.updated_at
        `;
        const saved = yield* findPatch(unit, target);
        if (saved === undefined) return yield* Effect.die(`the key patch of ${target} is gone`);
        return { result: saved, events: [unitChanged(unit, now)] };
      }),
      Effect.fnUntraced(function* (_, unit) {
        const names = Arr.flatMap(input.entries, ({ value }) =>
          isTemplated(value)
            ? Result.getOrElse(Templates.namesOf(value), (): ReadonlyArray<string> => [])
            : [],
        );
        const { project } = yield* Environment.read(unit);
        return yield* projectNeeds(unit, project, names);
      }),
    );

  const remove = (principal: Principal, id: Ids.UnitId, target: string, revision?: number) =>
    runUnitConfig(
      authorizer,
      principal,
      id,
      Effect.fn("KeyPatches.delete")(function* (unit) {
        const sql = yield* WriteSql;
        const current = yield* findPatch(unit, target);
        if (current === undefined) {
          const detail = "No keys are managed in this file.";
          return yield* KeyPatchError.make({ target, key: "", detail });
        }
        if (revision !== undefined && revision !== current.revision) {
          return yield* changed(target);
        }
        yield* sql`DELETE FROM key_patch WHERE unit_id = ${unit} AND target = ${target}`;
        const now = yield* Clock.currentTimeMillis;
        return { result: undefined, events: [unitChanged(unit, now)] };
      }),
    );

  /** Patches one file under its volume's write lock. */
  const patchFile = Effect.fn("KeyPatches.patchFile")(function* (
    located: PathAccess.Located,
    format: Runtime.PatchFormat,
    entries: ReadonlyArray<Runtime.KeyPatchEntry>,
  ) {
    const { directory, relPath, volume } = located;
    const maxBytes = Templates.MAX_MANAGED_FILE_BYTES;
    const read = yield* host.readFile(directory, relPath, { maxBytes });
    const text = yield* Effect.try({
      try: () =>
        new TextDecoder("utf-8", { fatal: true }).decode(Option.getOrUndefined(read)?.content),
      catch: () => PathAccess.refused(located.path, "the file is not UTF-8 text"),
    });
    const patched = Engine.patch(format, text, entries);
    if (patched.text === text) return { ...patched, written: false };
    const content = new TextEncoder().encode(patched.text);
    const replaced = yield* access.replacedOf(located);
    yield* access.checkRoom(volume, content.length, replaced.bytes, 1 - replaced.inodes);
    yield* access.capped(
      volume,
      content.length,
      host.writeFileAt(directory, relPath, content, access.ownerOf(located, replaced)),
    );
    yield* host.invalidateDiskUsageCache(directory);
    return { ...patched, written: true };
  });

  /** Before a start. What cannot be set is a warning, and never stops the start. */
  const apply = Effect.fn("KeyPatches.apply")(function* (
    unit: Ids.UnitId,
    inputs: Templates.TemplateInputs,
  ) {
    const patches = yield* readDb.read(selectPatches(unit));
    const files: Array<{ target: string; applied: ReadonlyArray<string>; written: boolean }> = [];
    /** Without a `key`, the whole file was left as it is. */
    const warnings: Array<{ target: string; key: string | null; reason: string }> = [];
    if (patches.length === 0) return { files, warnings };
    const templates = yield* Templates.load(unit, inputs, false).pipe(
      Effect.provideService(ReadDb, readDb),
      Effect.provideService(Secrets, secrets),
      Effect.catchTags({ SecretNotFound: Effect.die, SecretDecryptError: Effect.die }),
    );
    for (const { entries, format, target } of patches) {
      const filled: Array<Runtime.KeyPatchEntry> = [];
      for (const { key, value } of entries) {
        if (!isTemplated(value)) {
          filled.push({ key, value });
          continue;
        }
        const rendered = Templates.renderForHost(value, templates);
        if (Result.isFailure(rendered)) {
          warnings.push({ target, key, reason: rendered.failure.message });
        } else if (rendered.success.containsSecret) {
          warnings.push({ target, key, reason: "secrets are refused in managed keys" });
        } else {
          filled.push({ key, value: Redacted.value(rendered.success.content) });
        }
      }
      const outcome = yield* PathAccess.resolve(unit, target).pipe(
        Effect.flatMap(PathAccess.writable),
        Effect.flatMap(PathAccess.notRoot),
        Effect.flatMap(PathAccess.notReserved),
        readDb.read,
        Effect.flatMap((located) =>
          writes.serialize(located.volume.id, patchFile(located, format, filled)),
        ),
        Effect.result,
      );
      if (Result.isFailure(outcome)) {
        files.push({ target, applied: [], written: false });
        warnings.push({ target, key: null, reason: outcome.failure.message });
        continue;
      }
      const { applied, warnings: unset, written } = outcome.success;
      files.push({ target, applied, written });
      warnings.push(...Arr.map(unset, (warning) => ({ target, ...warning })));
    }
    return { files, warnings };
  });

  return { list, set, delete: remove, apply };
});
