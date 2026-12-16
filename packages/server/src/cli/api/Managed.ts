import { Ids, Runtime } from "@alloco/contract";
import { Bytes } from "@alloco/contract/pure";
import * as Arr from "effect/Array";
import { Argument, CliError, Command, Flag } from "effect/cli";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as Args from "./Args.ts";
import * as Calls from "./Calls.ts";
import type * as Client from "./Client.ts";
import { EXIT, stop, usage } from "./Exit.ts";
import * as Input from "./Input.ts";
import * as Parents from "./Parents.ts";
import * as Render from "./Render.ts";
import * as Restarts from "./Restarts.ts";
import * as Settings from "./Settings.ts";

const yesOrDash = (value: boolean) => (value ? "yes" : "-");

const showFiles = Render.answer(Runtime.ManagedFileList, (list) =>
  Render.table(
    ["FILE", "TARGET", "SIZE", "EXECUTABLE", "TEMPLATE", "REVISION"],
    Arr.map(list.files, (file) => [
      file.id,
      file.target,
      Bytes.format(file.bytes),
      yesOrDash(file.executable),
      yesOrDash(file.templated),
      String(file.revision),
    ]),
  ),
);

const showFile = Render.answer(Runtime.ManagedFile, (file) => [
  `${file.id} ${file.target} (revision ${file.revision})`,
]);

const showFileJson = Render.answer(Runtime.ManagedFile, () => []);

/** Like `file read`: the text as it is when piped, its tabs and lines kept on a terminal. */
const showContent = Effect.fn("Managed.showContent")(function* (file: Runtime.ManagedFile) {
  if (yield* Settings.Json) return yield* showFileJson(file);
  const interactive = yield* Render.Interactive;
  yield* interactive ? Render.out(Render.program(file.content)) : Console.log(file.content);
});

const fileId = Args.argument("file", Ids.ManagedFileId, "Managed file ID (mfl_...)");

const managedFile = (api: Client.V1, unit: Ids.UnitId, file: Ids.ManagedFileId) =>
  api.storage.listManagedFiles({ params: { unitId: unit } }).pipe(
    Effect.flatMap((list) =>
      Option.match(
        Arr.findFirst(list.files, (one) => one.id === file),
        {
          onNone: () => stop(EXIT.notFound, `error: no managed file ${file} on ${unit}`),
          onSome: Effect.succeed,
        },
      ),
    ),
  );

/** The file's unit, and the revision a change to it is based on. */
const basis = Effect.fn("Managed.basis")(function* (
  api: Client.V1,
  file: Ids.ManagedFileId,
  revision: Option.Option<number>,
) {
  const unitId = yield* Parents.unitOf(api, file);
  const based = Option.isSome(revision)
    ? revision.value
    : (yield* managedFile(api, unitId, file)).revision;
  return { unitId, based };
});

const toggle = (name: string, on: string) =>
  Flag.Boolean(name).pipe(Flag.withDescription(`${on} (--no-${name} to undo)`), Flag.optional);

const flags = {
  executable: toggle("executable", "Mode 0755 rather than 0644"),
  templated: toggle("templated", "Render it as a template before each start"),
};

const fileList = Command.make("list", { unit: Args.unitFlag }, ({ unit }) =>
  Calls.read((api) => api.storage.listManagedFiles({ params: { unitId: unit } }), showFiles),
).pipe(Command.withDescription("List the files alloco writes into a unit before every start"));

const fileShow = Command.make("show", { file: fileId }, ({ file }) =>
  Calls.read(
    (api) => Effect.flatMap(Parents.unitOf(api, file), (unit) => managedFile(api, unit, file)),
    showContent,
  ),
).pipe(
  Command.withDescription(
    "Print a managed file's content: its template or text, never a rendering",
  ),
);

const fileCreate = Command.make(
  "create",
  {
    unit: Args.unitFlag,
    target: Args.argument(
      "target",
      Runtime.ManagedFileCreate.fields.target,
      "Absolute path inside the container",
    ),
    content: Input.fileArgument("content", "Local file holding the content"),
    ...flags,
  },
  ({ unit, target, content, executable, templated }) =>
    Effect.flatMap(Input.text(content), (text) =>
      Calls.send((api) =>
        api.storage.createManagedFile({
          params: { unitId: unit },
          payload: {
            target,
            content: text,
            ...Args.some("executable", executable),
            ...Args.some("templated", templated),
          },
        }),
      ),
    ).pipe(
      Effect.tap(showFile),
      Effect.flatMap(({ unitId }) => Restarts.note({ unitId }, "files")),
    ),
).pipe(Command.withDescription("Have alloco write a file into the container before every start"));

const fileEdit = Command.make(
  "edit",
  {
    file: fileId,
    content: Input.fileArgument("content", "Local file holding the new content").pipe(
      Argument.optional,
    ),
    ...flags,
    revision: Args.revision,
  },
  ({ file, content, executable, templated, revision }) =>
    Effect.gen(function* () {
      if (Option.isNone(content) && Option.isNone(executable) && Option.isNone(templated)) {
        return yield* usage("pass new content, --executable, or --templated");
      }
      const text = yield* Effect.transposeOption(Option.map(content, Input.text));
      const edited = yield* Calls.send((api) =>
        Effect.flatMap(basis(api, file, revision), ({ unitId, based }) =>
          api.storage.updateManagedFile({
            params: { unitId, fileId: file },
            payload: {
              ...Args.some("content", text),
              ...Args.some("executable", executable),
              ...Args.some("templated", templated),
              revision: based,
            },
          }),
        ),
      );
      yield* showFile(edited);
      yield* Restarts.note({ unitId: edited.unitId }, "files");
    }),
).pipe(Command.withDescription("Change a managed file's content or mode"));

const fileDelete = Command.make(
  "delete",
  { file: fileId, revision: Args.revision },
  ({ file, revision }) =>
    Calls.send((api) =>
      Effect.flatMap(basis(api, file, revision), ({ unitId, based }) =>
        Effect.as(
          api.storage.deleteManagedFile({
            params: { unitId, fileId: file },
            query: { revision: based },
          }),
          unitId,
        ),
      ),
    ).pipe(
      Effect.tap(Render.done(`deleted ${file}`, { fileId: file })),
      Effect.flatMap((unitId) => Restarts.note({ unitId }, "files")),
    ),
).pipe(Command.withDescription("Stop writing a managed file"));

export const managed = Command.make("managed-file").pipe(
  Command.withDescription("Manage the files alloco writes into a unit before every start"),
  Command.withSubcommands([fileList, fileShow, fileCreate, fileEdit, fileDelete]),
);

const scalarText = (value: Runtime.PatchScalar) => String(value);

const showPatches = Render.answer(Runtime.KeyPatchList, (list) =>
  Render.table(
    ["TARGET", "FORMAT", "KEYS", "REVISION"],
    Arr.map(list.patches, (patch) => [
      patch.target,
      patch.format,
      Arr.join(
        Arr.map(patch.entries, (entry) => `${entry.key}=${scalarText(entry.value)}`),
        ", ",
      ),
      String(patch.revision),
    ]),
  ),
);

const showPatch = Render.answer(Runtime.KeyPatch, (patch) => [
  `${patch.target}: ${patch.entries.length} keys (revision ${patch.revision})`,
]);

const decodeLiteral = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Union([Schema.Finite, Schema.Boolean, Schema.String])),
);

/** A JSON number, `true`, `false`, or quoted string as that value; anything else as text. */
const scalarOf = (text: string): Runtime.PatchScalar =>
  Option.getOrElse(decodeLiteral(text), () => text);

const decodeEntries = Args.parse(Runtime.KeyPatchSet.fields.entries);

const entries = Flag.String("entry").pipe(
  Flag.withMetavar("KEY=VALUE"),
  Flag.withDescription(
    'A key to keep set (repeatable); VALUE is a JSON number, true, false, or "string", else text',
  ),
  Flag.atLeast(1),
  Flag.mapEffect((pairs) => {
    const parsed = Arr.map(pairs, (pair) => {
      const at = pair.indexOf("=");
      return at <= 0 ? undefined : { key: pair.slice(0, at), value: scalarOf(pair.slice(at + 1)) };
    });
    return Arr.some(parsed, (entry) => entry === undefined)
      ? Effect.fail(CliError.ValidationError.make({ message: "--entry: expected KEY=VALUE" }))
      : decodeEntries(parsed);
  }),
);

const patchTarget = Args.argument(
  "target",
  Runtime.KeyPatchSet.fields.target,
  "Absolute path inside the container of the file to patch",
);

/** The revision of the patch on `target`, `null` when it has none. */
const patchRevision = (api: Client.V1, unit: Ids.UnitId, target: string) =>
  Effect.map(api.storage.listKeyPatches({ params: { unitId: unit } }), (list) =>
    Option.match(
      Arr.findFirst(list.patches, (patch) => patch.target === target),
      { onNone: () => null, onSome: (patch) => patch.revision },
    ),
  );

const patchList = Command.make("list", { unit: Args.unitFlag }, ({ unit }) =>
  Calls.read((api) => api.storage.listKeyPatches({ params: { unitId: unit } }), showPatches),
).pipe(Command.withDescription("List the keys alloco keeps set in a unit's files"));

const patchSet = Command.make(
  "set",
  {
    unit: Args.unitFlag,
    target: patchTarget,
    format: Flag.Literals("format", Runtime.PatchFormat.literals).pipe(
      Flag.withDescription("How the file is written"),
    ),
    entries,
    revision: Args.revision,
  },
  ({ unit, target, format, entries: kept, revision }) =>
    Calls.send((api) =>
      Effect.flatMap(
        Option.match(revision, {
          onNone: () => patchRevision(api, unit, target),
          onSome: (given) => Effect.succeed<number | null>(given),
        }),
        (based) =>
          api.storage.setKeyPatch({
            params: { unitId: unit },
            payload: { target, format, entries: kept, revision: based },
          }),
      ),
    ).pipe(Effect.flatMap(showPatch)),
).pipe(
  Command.withDescription(
    "Keep these keys set in a file, written format-preserving before every start; replaces the file's patch",
  ),
);

const patchDelete = Command.make(
  "delete",
  {
    unit: Args.unitFlag,
    target: patchTarget,
    revision: Args.revision,
  },
  ({ unit, target, revision }) =>
    Calls.send((api) =>
      Option.match(revision, {
        onNone: () =>
          Effect.flatMap(patchRevision(api, unit, target), (based) =>
            Effect.fromNullishOr(based).pipe(
              Effect.catch(() => stop(EXIT.notFound, `error: no key patch on ${target}`)),
            ),
          ),
        onSome: Effect.succeed,
      }).pipe(
        Effect.flatMap((based) =>
          api.storage.deleteKeyPatch({
            params: { unitId: unit },
            query: { target, revision: based },
          }),
        ),
      ),
    ).pipe(Effect.andThen(Render.done(`deleted the key patch on ${target}`, { target }))),
).pipe(Command.withDescription("Stop patching a file"));

export const keyPatch = Command.make("key-patch").pipe(
  Command.withDescription("Manage the keys alloco keeps set in a unit's config files"),
  Command.withSubcommands([patchList, patchSet, patchDelete]),
);
