import { Access, Ids } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import type { Viewer } from "#access/AccessPolicy.ts";
import { Authorizer } from "#access/Authorizer.ts";
import type { Principal } from "#access/PrincipalLoader.ts";
import * as Builtins from "#catalog/BuiltinVariables.ts";
import * as Environment from "#catalog/Environment.ts";
import { desiredRecipe, optionalVariables, unsealedSecret } from "#recipes/RecipeRevisions.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { NotFound, Conflict, Invalid } from "#store/StoreErrors.ts";
import { WriteSql } from "#store/WriteSql.ts";

import { mutateInTx, refuseSharedPlaces } from "./ManagedFilePlacement.ts";
import { selectFiles, fetchFile } from "./ManagedFileRows.ts";
import { makeManagedFileRuntime } from "./ManagedFileRuntime.ts";
import * as Templates from "./Templates.ts";
import { MAX_MANAGED_FILE_BYTES, utf8Length } from "./Templates.ts";
import {
  type ConfigNeed,
  projectNeeds,
  readUnitConfig,
  unitChanged,
  runUnitConfig,
} from "./UnitConfigAccess.ts";
import { isNormalizedTarget } from "./VolumePaths.ts";

/** Where `alloco install` keeps managed files outside volumes: in memory, under the host's `/run`. */
export const DEFAULT_MANAGED_DIR = "/run/alloco-managed";

interface ManagedFileCreate {
  readonly target: string;
  readonly content: string;
  readonly executable?: boolean | undefined;
}

interface ManagedFileUpdate {
  readonly content?: string | undefined;
  readonly executable?: boolean | undefined;
  readonly revision?: number | undefined;
}

const checkContent = Effect.fn("ManagedFiles.checkContent")(function* (content: string) {
  const bytes = utf8Length(content);
  if (bytes > MAX_MANAGED_FILE_BYTES) {
    return yield* Invalid.make({
      code: "managed_file_too_large",
      detail: `This managed file is ${bytes} bytes. The limit is ${MAX_MANAGED_FILE_BYTES} UTF-8 bytes.`,
    });
  }
  yield* Effect.fromResult(Templates.parse(content));
});

/** Refuses a target already used by another managed file or a key patch. */
const refuseTakenTarget = Effect.fn("ManagedFiles.refuseTakenTarget")(function* (
  unit: Ids.UnitId,
  target: string,
) {
  if (!isNormalizedTarget(target)) {
    return yield* Conflict.make({
      code: "managed_file_conflict",
      detail: `${target}: ${"Use an absolute, normalized file path."}`,
    });
  }
  const sql = yield* ReadSql;
  const files = yield* sql`
    SELECT count(*) AS count FROM managed_file WHERE unit_id = ${unit} AND target = ${target}
  `.pipe(Rows.count);
  if (files > 0)
    return yield* Conflict.make({
      code: "managed_file_conflict",
      detail: `${target}: ${"Another managed file has this target."}`,
    });
  const patches = yield* sql`
    SELECT count(*) AS count FROM key_patch WHERE unit_id = ${unit} AND target = ${target}
  `.pipe(Rows.count);
  if (patches > 0) {
    return yield* Conflict.make({
      code: "managed_file_conflict",
      detail: `${target}: ${"Managed keys already patch this file."}`,
    });
  }
});

const ProjectRow = Schema.Struct({ project_id: Ids.ProjectId });

/** Hide inherited names as well as their values from server-only readers. */
const previewEnvironment = Effect.fn("ManagedFiles.previewEnvironment")(function* (
  viewer: Viewer,
  unit: Ids.UnitId,
) {
  const environment = yield* Environment.read(unit);
  if (environment.project.length === 0) return { environment, hidden: undefined };
  const sql = yield* ReadSql;
  const { project_id: project } = yield* sql`
    SELECT project_id FROM unit WHERE id = ${unit}
  `.pipe(Rows.one(ProjectRow));
  const decision = yield* viewer.decide({
    action: "config.read",
    targets: { scope: Access.projectScope(project) },
  });
  if (decision.status === "allow") return { environment, hidden: undefined };
  return {
    environment: { own: environment.own, project: [] },
    hidden: new Set(Arr.map(environment.project, ({ key }) => key)),
  };
});

/**
 * What saving `content` on `unit` takes: the right to read its secrets too where it names one, or
 * the file would hand it over. The project's counts under a plain value of the server's own, which
 * the same right to its settings could remove later. Someone who may not read the settings is not
 * told which names are secret. A name the project holds takes the project's rights as well.
 */
const needsOf = Effect.fn("ManagedFiles.needsOf")(function* (
  viewer: Viewer,
  unit: Ids.UnitId,
  content: string | undefined,
) {
  const targets = { scope: Access.unitScope(unit) };
  const reveals: ConfigNeed = { action: "secret.reveal", targets };
  const names =
    content === undefined
      ? []
      : Result.getOrElse(Templates.namesOf(content), (): ReadonlyArray<string> => []);
  if (names.length === 0) return [];
  const { own, project } = yield* Environment.read(unit);
  const projects = yield* projectNeeds(unit, project, names);
  const reads = yield* viewer.decide({ action: "config.read", targets });
  if (reads.status === "deny") return projects;
  const secrets = Environment.secretsOf([...own, ...project]);
  return Arr.some(secrets, ({ key }) => names.includes(key)) ? [reveals, ...projects] : projects;
});

export interface Options {
  readonly managedDir?: string;
}

const make = Effect.fn("ManagedFiles.make")(function* (options: Options = {}) {
  const authorizer = yield* Authorizer;
  const {
    sources,
    writeIntoVolumes,
    pruneSources,
    materialize,
    ownsSource,
    verifySources,
    removeSources,
    redactDropped,
  } = yield* makeManagedFileRuntime(options.managedDir ?? DEFAULT_MANAGED_DIR);

  const list = (principal: Principal, unit: Ids.UnitId) =>
    readUnitConfig(authorizer, principal, unit, selectFiles(unit));

  /**
   * Renders the draft `content` as the unit's next start would, writing nothing. Secrets are never
   * decrypted: each shows as `Templates.SECRET_MASK`. A project's variable is as unknown as a typo
   * to a caller without `settings.read` on the project.
   */
  const preview = Effect.fn("ManagedFiles.preview")(function* (
    principal: Principal,
    unit: Ids.UnitId,
    content: string,
  ) {
    const seen = yield* authorizer.read(
      principal,
      Effect.fnUntraced(function* (viewer) {
        yield* viewer.require("config.read", { scope: Access.unitScope(unit) });
        yield* checkContent(content);
        const parsed = yield* Effect.fromResult(Templates.namesOf(content));
        const names = new Set(parsed);
        const { environment, hidden } = yield* previewEnvironment(viewer, unit);
        const builtins = yield* Builtins.read(unit, "all");
        if (Option.isNone(builtins)) return yield* NotFound.make({ resource: unit });
        const recipe = yield* desiredRecipe(unit);
        const used = Arr.filter(Environment.effective(environment), ({ key }) => names.has(key));
        const unsealed = Option.flatMap(recipe, (found) => unsealedSecret(found, used));
        if (Option.isSome(unsealed)) {
          return yield* Conflict.make({
            code: "unit_not_startable",
            detail: `Set ${unsealed.value.key} as a secret before using it in a file.`,
          });
        }
        return {
          hidden,
          builtins: builtins.value,
          environment,
          optional: Option.getOrUndefined(Option.map(recipe, optionalVariables)),
        };
      }),
    );
    const templates = yield* sources.load(unit, seen.value, false).pipe(
      // Nothing is decrypted without `reveal`.
      Effect.catchTags({ SecretNotFound: Effect.die, SecretDecryptError: Effect.die }),
    );
    return yield* Effect.fromResult(
      Templates.preview(content, { ...templates, hidden: seen.value.hidden }),
    );
  });

  const create = (principal: Principal, id: Ids.UnitId, input: ManagedFileCreate) =>
    runUnitConfig(
      authorizer,
      principal,
      id,
      Effect.fn("ManagedFiles.create")(function* (unit) {
        const sql = yield* WriteSql;
        const executable = input.executable === true;
        yield* checkContent(input.content);
        yield* refuseTakenTarget(unit, input.target);
        const id = yield* Ids.make("mfl");
        const now = yield* Clock.currentTimeMillis;
        yield* sql`
          INSERT INTO managed_file
            (id, unit_id, target, kind, executable, content, created_at, updated_at)
          VALUES (${id}, ${unit}, ${input.target}, 'text', ${executable ? 1 : 0},
            ${input.content}, ${now}, ${now})
        `;
        yield* refuseSharedPlaces(unit);
        const created = yield* fetchFile(unit, id);
        return {
          result: created,
          events: [unitChanged(unit, now)],
        };
      }),
      (viewer, unit) => needsOf(viewer, unit, input.content),
    );

  const update = (
    principal: Principal,
    id: Ids.UnitId,
    file: Ids.ManagedFileId,
    input: ManagedFileUpdate,
  ) =>
    runUnitConfig(
      authorizer,
      principal,
      id,
      Effect.fn("ManagedFiles.update")(function* (unit) {
        const sql = yield* WriteSql;
        const current = yield* fetchFile(unit, file);
        if (input.revision !== undefined && input.revision !== current.revision) {
          return yield* Conflict.make({
            code: "stale_revision",
            detail: `${current.target}: The file changed (revision ${current.revision}, requested ${input.revision}). Reload and retry.`,
          });
        }
        const content = input.content ?? current.content;
        const executable = input.executable ?? current.executable;
        if (input.content !== undefined) yield* checkContent(content);
        const now = yield* Clock.currentTimeMillis;
        yield* sql`
          UPDATE managed_file SET content = ${content}, executable = ${executable ? 1 : 0},
            revision = revision + 1, updated_at = ${now}
          WHERE id = ${current.id}
        `;
        return {
          result: yield* fetchFile(unit, file),
          events: [unitChanged(unit, now)],
        };
      }),
      (viewer, unit) => needsOf(viewer, unit, input.content),
    );

  /**
   * Deletes the managed file's row. If its rendering in a volume contained a secret, the file is
   * then redacted in place (`redactDropped`). If the host refuses the overwrite, the redaction
   * stays recorded (and the path stays out of backups) for the next pass. A plain or
   * never-rendered file is left in its volume unchanged.
   */
  const remove = Effect.fn("ManagedFiles.delete")(function* (
    principal: Principal,
    id: Ids.UnitId,
    file: Ids.ManagedFileId,
    /** The revision the caller read; the delete is refused if the file has changed since. */
    revision?: number,
  ) {
    const ran = yield* runUnitConfig(
      authorizer,
      principal,
      id,
      Effect.fn("ManagedFiles.deleteBody")(function* (unit) {
        const sql = yield* WriteSql;
        const current = yield* fetchFile(unit, file);
        if (revision !== undefined && revision !== current.revision) {
          return yield* Conflict.make({
            code: "stale_revision",
            detail: `${current.target}: The file changed (revision ${current.revision}, requested ${revision}). Reload and retry.`,
          });
        }
        yield* mutateInTx(unit, sql`DELETE FROM managed_file WHERE id = ${current.id}`);
        const now = yield* Clock.currentTimeMillis;
        return { result: current, events: [unitChanged(unit, now)] };
      }),
    );
    yield* redactDropped(ran.unitId, null).pipe(
      Effect.catchTags({
        HostFsError: (error) =>
          Effect.logWarning("a dropped secret file stayed in its volume", error),
      }),
    );
  });

  return {
    list,
    preview,
    create,
    update,
    delete: remove,
    materialize,
    writeIntoVolumes,
    redactDropped,
    ownsSource,
    verifySources,
    pruneSources,
    removeSources,
  };
});

export class ManagedFiles extends Context.Service<
  ManagedFiles,
  Effect.Success<ReturnType<typeof make>>
>()("alloco/storage/ManagedFiles") {}

export const layer = (options?: Options) => Layer.effect(ManagedFiles, make(options));
