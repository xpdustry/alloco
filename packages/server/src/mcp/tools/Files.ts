import { Backups, Files, Ids, Runtime } from "@alloco/contract";
import { Tool, Toolkit } from "effect/ai";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import { Base64 } from "effect/encoding";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import {
  CHANGES,
  MAX_TEXT_CHARS,
  ManagedFileId,
  READS,
  type Refused,
  type Sent,
  UnitParams,
  type V1,
  WAITS,
  awaitable,
  awaited,
  call,
  change,
  changed,
  emptied,
  op,
  refused,
  started,
  tool,
  restartParams,
  restarting,
  savedThenRestarted,
} from "./Shared.ts";

const PathParams = { ...UnitParams, path: Files.FilePath };

const Encoding = Schema.Literals(["utf8", "base64"]);

const FileText = Schema.Struct({
  path: Schema.String,
  mode: Schema.String,
  version: Schema.String.annotate({
    description: "What a write based on this read passes as `version`.",
  }),
  encoding: Encoding,
  content: Schema.String,
});

const FilesEdit = Schema.Union([
  op("mkdir", Files.FileTarget.fields),
  op("rename", Files.FileRename.fields),
  op("delete", Files.FileTarget.fields),
  op("extract", Files.ArchiveExtract.fields),
  op("compress", Files.ArchiveCompress.fields),
]).annotate({
  description:
    "`mkdir` a directory (parents too); `rename` (never replaces `to`); `delete` a file or directory with its contents; `extract` a tar/zip `archive` into a folder; `compress` files and folders of one folder (`sources`) into `archive` without pausing the server (stop it with alloco_operation_cancel), the extension (.tar.gz, .tar.xz, .tar.zst, .zip, .tar) picking the format. `replace` lets extract/compress overwrite.",
});

const ManagedFileSummary = Schema.Struct({
  id: Runtime.ManagedFile.fields.id,
  unitId: Runtime.ManagedFile.fields.unitId,
  target: Runtime.ManagedFile.fields.target,
  executable: Runtime.ManagedFile.fields.executable,
  bytes: Runtime.ManagedFile.fields.bytes,
  large: Runtime.ManagedFile.fields.large,
  revision: Runtime.ManagedFile.fields.revision,
  createdAt: Runtime.ManagedFile.fields.createdAt,
});

const ManagedFilesEdit = Schema.Union([
  op("create", Runtime.ManagedFileCreate.fields),
  op("update", { fileId: ManagedFileId, ...Runtime.ManagedFileUpdate.fields }),
  op("delete", {
    fileId: ManagedFileId,
    revision: Runtime.ManagedFileUpdate.fields.revision,
  }),
]).annotate({
  description:
    "`create` needs an absolute, normalised `target`. `executable` defaults to false. A conflict with another managed file, key patch, reserved volume name or server sharing the volume returns `managed_file_conflict`. For `update` and `delete`, send `fileId` and the last `revision` you read. Update at least one of `content` or `executable`. The target is fixed. Deleting the definition leaves plain files in place and redacts files containing rendered secrets. Bind mounts outside volumes disappear when the container is replaced.",
});

export const definitions = [
  tool("alloco_files_list", READS, {
    description:
      "List entries in a directory inside a unit's volumes (live data on disk, not managed-file definitions). `path` must be absolute inside the container. Entries with `managed` (`readable` or `hidden`) are written by alloco from the unit's managed files before every start: inspect or change their definitions with alloco_managed_files_list, alloco_managed_file_get and alloco_managed_files_edit.",
    parameters: Schema.Struct(PathParams),
    success: Files.FileListing,
  }),
  tool("alloco_files_read", READS, {
    description: `Read up to ${MAX_TEXT_CHARS} bytes from a file in a mounted volume. Returns the octal mode and UTF-8 text or base64 (see \`encoding\`). For a managed file, this reads the rendered copy on disk. Literal files require \`settings.read\`, templates \`secrets.manage\`. Only set \`includeSecrets\` if the task requires the rendered secret. To inspect the source without expanding variables, use alloco_managed_file_get.`,
    parameters: Schema.Struct({
      ...PathParams,
      includeSecrets: Schema.optionalKey(Schema.Boolean).annotate({
        description: "Allow rendered secret values in the result. Defaults to false.",
      }),
    }),
    success: FileText,
  }),
  tool("alloco_files_search", READS, {
    description: `Find a literal text (never a pattern) within the lines of a file of any size in a mounted volume, such as a log too large for alloco_files_read. Returns each match's 1-based \`line\`, the byte \`offset\` where it starts, and its line's \`text\` (a long line is cut around the match: \`clippedBefore\`, \`clippedAfter\`), up to \`limit\` matches (${Files.SEARCH_DEFAULT_LIMIT} by default, ${Files.SEARCH_LIMIT} at most); \`truncated\` means more follow. Binary files are refused (\`path_refused\`). A managed file holding a rendered secret needs \`includeSecrets\`, as for alloco_files_read.`,
    parameters: Schema.Struct({
      ...PathParams,
      query: Files.SearchText,
      caseSensitive: Schema.optionalKey(Schema.Boolean).annotate({
        description: "Match letter case exactly. Defaults to false.",
      }),
      limit: Schema.optionalKey(
        Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: Files.SEARCH_LIMIT })).annotate({
          description: `Most matches to return. Defaults to ${Files.SEARCH_DEFAULT_LIMIT}.`,
        }),
      ),
      includeSecrets: Schema.optionalKey(Schema.Boolean).annotate({
        description: "Allow rendered secret values in the result. Defaults to false.",
      }),
    }),
    success: Files.FileSearch,
  }),
  tool("alloco_files_write", CHANGES, {
    description: `Write or overwrite a live file in a unit's volumes (for declarative files alloco should write before every start, use alloco_managed_files_edit instead; volume edits to a managed path require \`settings.write\` and are overwritten on the next start). \`encoding\` defaults to \`utf8\` (use \`base64\` for binary). Refused (\`stale_revision\`) when the file changed since the read whose \`version\` it passes: read it again and redo the change. Returns the new \`version\`.`,
    parameters: Schema.Struct({
      ...PathParams,
      version: Files.FileVersion.annotate({
        description:
          "The `version` alloco_files_read returned for the file this write replaces; `*` replaces whatever is there, `new` only creates a file that does not exist yet.",
      }),
      content: Schema.String.annotate({
        description: "File contents (UTF-8 string or base64 per encoding).",
      }),
      encoding: Schema.optionalKey(
        Encoding.annotate({ description: "Input encoding: utf8 (default) or base64." }),
      ),
    }),
    success: changed(
      Schema.Struct({ path: Schema.String, bytes: Schema.Int, version: Files.FileVersion }),
    ),
  }),
  tool("alloco_files_edit", CHANGES, {
    description: `Manage live files in a unit's volumes, one \`edit\` per call: mkdir, rename, delete, extract or compress (paths absolute inside the container). mkdir answers \`null\` once done; the others run as an operation and return its \`operationId\`: ${WAITS} Its \`problem\` says why a refused one failed (\`already_exists\` with \`entries\`: retry with \`replace\`). Write contents with alloco_files_write; manage declarative config files written before every start with alloco_managed_files_edit (archives exclude managed paths; moving or deleting a managed path in a volume requires \`settings.write\`, and moving one what reading it does too).`,
    parameters: awaitable({ ...UnitParams, edit: FilesEdit }),
    success: started(Schema.NullOr(Backups.OperationAccepted)),
  }),
  tool("alloco_managed_files_list", READS, {
    description:
      "List a unit's managed files without their `content`: declarative files stored in unit configuration that alloco writes into the container before every start (distinct from live volume files in alloco_files_list). Targets inside a mounted writable volume are written there before every start (and excluded from backups unless the volume enables `includeManagedFiles`); targets outside every volume are bind-mounted read-only. Returns each file's `id`, `target`, `executable`, `bytes`, `large`, and `revision`. Read one file's stored template with alloco_managed_file_get; create, update or delete with alloco_managed_files_edit. Needs `settings.read` on the unit.",
    parameters: Schema.Struct(UnitParams),
    success: Schema.Struct({ files: Schema.Array(ManagedFileSummary) }),
  }),
  tool("alloco_managed_file_get", READS, {
    description: `Get one managed file of a unit with its stored \`content\` (up to ${MAX_TEXT_CHARS} bytes; larger files are refused 413 so edits never write back truncated content — use the CLI or panel for larger ones). \`content\` is always the stored template, never a rendering, so secret variable values never appear in it. Distinct from alloco_files_read, which reads live bytes from a mounted volume. Returns the \`revision\` alloco_managed_files_edit takes. Needs \`settings.read\` on the unit.`,
    parameters: Schema.Struct({ ...UnitParams, fileId: ManagedFileId }),
    success: Runtime.ManagedFile,
  }),
  tool("alloco_managed_files_edit", CHANGES, {
    description: `Create, update or delete one of a unit's managed files per call (declarative config files alloco writes before every start, distinct from live volume writes in alloco_files_write). Returns file metadata without \`content\` (null on delete), including the new \`revision\`. Changes take effect on the unit's next start (pass \`restart: true\` to restart a running unit once saved). Never put secret values directly in \`content\`: store secrets with alloco_variables_edit (\`kind: "secret"\`) and reference them as \`{{NAME}}\`. \`{{NAME}}\` fills unit variables, project variables, or built-ins (\`ALLOCO_ORG\`, \`ALLOCO_PROJECT\`, \`ALLOCO_SERVER\`, \`ALLOCO_DOMAIN\`, \`ALLOCO_URL\`, \`ALLOCO_PORT_<NAME>\`), or nothing for an unset variable the unit's recipe declares with no default, generated value or requirement, \`\\{{\` escapes a literal \`{{\`, and syntax is checked on save (\`template_error\`); multi-line values only fit a \`{{NAME}}\` on its own line, and variable resolution plus the 4 MiB rendered limit are checked on start. Outside volumes, files are mounted read-only and require memory-backed storage when they contain secrets. Mode is \`0644\` (\`0755\` when \`executable\`), tightened to \`0400\`/\`0500\` when a rendered template uses a secret (group-accessible in shared volumes). Both \`update\` and \`delete\` require the \`revision\` you read and fail \`stale_revision\` if it moved: read again and review before retrying. Needs \`settings.write\` on the unit, and \`secrets.manage\` too where \`content\` names a secret variable.`,
    parameters: awaitable({
      ...UnitParams,
      edit: ManagedFilesEdit,
      ...restartParams("the server if it waits for a restart for its managed files"),
    }),
    success: restarting(changed(Schema.NullOr(ManagedFileSummary))),
  }),
] as const;

const toolkit = Toolkit.make(...definitions);
type Params<N extends keyof typeof toolkit.tools> = Tool.Parameters<(typeof toolkit.tools)[N]>;

const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const encoder = new TextEncoder();

const textOf = (bytes: Uint8Array) =>
  Result.match(
    Result.try(() => decoder.decode(bytes)),
    {
      onSuccess: (content) => ({ encoding: "utf8" as const, content }),
      onFailure: () => ({ encoding: "base64" as const, content: Base64.encode(bytes) }),
    },
  );

const bytesOf = (content: string, encoding: "utf8" | "base64" | undefined) =>
  encoding === "base64"
    ? Effect.mapError(Effect.fromResult(Base64.decode(content)), () =>
        refused(400, "Invalid base64 in `content`.", {}),
      )
    : Effect.succeed(encoder.encode(content));

/** Refuses what a read or search returned of a file holding a rendered secret, unless asked for. */
const revealing = (
  path: string,
  headers: { readonly [Files.FILE_SECRET_HEADER]?: "rendered" },
  includeSecrets: boolean,
) => {
  if (headers[Files.FILE_SECRET_HEADER] !== "rendered" || includeSecrets) return Effect.void;
  const refusal: Refused = {
    status: 428,
    title: "This file holds a secret alloco rendered into it.",
    hint: `${path} is a managed file holding a secret. Call again with \`includeSecrets: true\` if the task needs it; alloco_managed_file_get reads its template without secrets.`,
    problem: { path },
  };
  return Effect.fail(refusal);
};

const readFile = Effect.fn("Handlers.readFile")(function* (
  api: V1,
  unitId: Ids.UnitId,
  path: string,
  includeSecrets: boolean,
) {
  const read = yield* call(api.files.readFile({ params: { unitId }, query: { path } }));
  yield* revealing(path, read.headers, includeSecrets);
  if (read.body.length > MAX_TEXT_CHARS) {
    return yield* Effect.fail(
      refused(413, "File too large to read through a tool.", {
        detail: `${path} holds ${read.body.length} bytes; at most ${MAX_TEXT_CHARS} are read.`,
      }),
    );
  }
  return {
    path,
    mode: String(read.headers["x-alloco-file-mode"]),
    version: read.headers.etag,
    ...textOf(read.body),
  };
});

const searchFile = Effect.fn("Handlers.searchFile")(function* (
  api: V1,
  unitId: Ids.UnitId,
  path: string,
  options: { readonly query: string; readonly caseSensitive?: boolean; readonly limit?: number },
  includeSecrets: boolean,
) {
  const searched = yield* call(
    api.files.searchFile({ params: { unitId }, query: { path, ...options } }),
  );
  yield* revealing(path, searched.headers, includeSecrets);
  return searched.body;
});

const managedFileSummary = (file: Runtime.ManagedFile) => Struct.omit(file, ["content"]);

const managedFileGet = Effect.fn("Handlers.managedFileGet")(function* (
  api: V1,
  unitId: Ids.UnitId,
  fileId: Ids.ManagedFileId,
) {
  const list = yield* call(api.storage.listManagedFiles({ params: { unitId } }));
  const file = Arr.findFirst(list.files, (one) => one.id === fileId);
  if (Option.isNone(file)) {
    return yield* Effect.fail(refused(404, "Resource not found", { id: fileId }));
  }
  if (file.value.bytes > MAX_TEXT_CHARS || file.value.content.length > MAX_TEXT_CHARS) {
    return yield* Effect.fail(
      refused(413, "Managed file too large to read through a tool.", {
        detail: `${file.value.target} (${file.value.id}) holds ${file.value.bytes} bytes; at most ${MAX_TEXT_CHARS} are read through a tool. Use the CLI or panel to read larger managed files.`,
      }),
    );
  }
  return file.value;
});

const managedFilesEdit = (
  api: V1,
  unitId: Ids.UnitId,
  edit: Params<"alloco_managed_files_edit">["edit"],
): Effect.Effect<{ readonly result: ReturnType<typeof managedFileSummary> | null }, Refused> => {
  switch (edit.op) {
    case "create":
      return change(
        Effect.map(
          api.storage.createManagedFile({
            params: { unitId },
            payload: Struct.omit(edit, ["op"]),
          }),
          managedFileSummary,
        ),
      );
    case "update":
      if (edit.content === undefined && edit.executable === undefined) {
        return Effect.fail(refused(400, "Pass `content` or `executable`.", {}));
      }
      return change(
        Effect.map(
          api.storage.updateManagedFile({
            params: { unitId, fileId: edit.fileId },
            payload: Struct.omit(edit, ["op", "fileId"]),
          }),
          managedFileSummary,
        ),
      );
    case "delete":
      return change(
        emptied(
          api.storage.deleteManagedFile({
            params: { unitId, fileId: edit.fileId },
            query: { revision: edit.revision },
          }),
        ),
      );
  }
};

const filesEdit = (
  api: V1,
  unitId: Ids.UnitId,
  edit: Params<"alloco_files_edit">["edit"],
): Sent<Backups.OperationAccepted | null, V1["files"]["renameFile"]> => {
  const params = { unitId };
  switch (edit.op) {
    case "mkdir":
      return emptied(api.files.makeDirectory({ params, payload: Struct.omit(edit, ["op"]) }));
    case "rename":
      return api.files.renameFile({ params, payload: Struct.omit(edit, ["op"]) });
    case "delete":
      return api.files.deleteFile({ params, payload: Struct.omit(edit, ["op"]) });
    case "extract":
      return api.files.extractArchive({ params, payload: Struct.omit(edit, ["op"]) });
    case "compress":
      return api.files.compressArchive({ params, payload: Struct.omit(edit, ["op"]) });
  }
};

export const handlers = (api: V1) =>
  toolkit.of({
    alloco_files_list: ({ unitId, path }) =>
      call(api.files.listFiles({ params: { unitId }, query: { path } })),
    alloco_files_read: ({ unitId, path, includeSecrets }) =>
      readFile(api, unitId, path, includeSecrets === true),
    alloco_files_search: ({ unitId, path, query, caseSensitive, limit, includeSecrets }) =>
      searchFile(
        api,
        unitId,
        path,
        {
          query,
          ...(caseSensitive === undefined ? {} : { caseSensitive }),
          ...(limit === undefined ? {} : { limit }),
        },
        includeSecrets === true,
      ),
    alloco_files_write: ({ unitId, path, version, content, encoding }) =>
      Effect.flatMap(bytesOf(content, encoding), (bytes) =>
        change(
          Effect.map(
            api.files.writeFile({
              params: { unitId },
              ...(version === "new"
                ? { query: { path, createOnly: true }, headers: {} }
                : { query: { path }, headers: { "if-match": version } }),
              payload: bytes,
            }),
            (written) => ({ path, bytes: bytes.length, version: written.version }),
          ),
        ),
      ),
    alloco_files_edit: ({ unitId, edit, waitMs }) =>
      awaited(api, waitMs, filesEdit(api, unitId, edit)),
    alloco_managed_files_list: ({ unitId }) =>
      call(
        Effect.map(api.storage.listManagedFiles({ params: { unitId } }), (list) => ({
          files: Arr.map(list.files, managedFileSummary),
        })),
      ),
    alloco_managed_file_get: ({ unitId, fileId }) => managedFileGet(api, unitId, fileId),
    alloco_managed_files_edit: ({ unitId, edit, restart, waitMs }) =>
      savedThenRestarted(
        api,
        { unitId },
        "files",
        { restart, waitMs },
        managedFilesEdit(api, unitId, edit),
      ),
  });
