import { Bytes, Ids, Runtime } from "@alloco/contract";
import * as Arr from "effect/Array";
import { Argument, CliError, Command, Flag } from "effect/cli";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as Calls from "./ApiCalls.ts";
import type * as Client from "./ApiClient.ts";
import * as Args from "./CliArgs.ts";
import { EXIT, stop, usage } from "./CliErrors.ts";
import * as Render from "./CliRender.ts";
import * as Res from "./CliResource.ts";
import * as Settings from "./CliSettings.ts";
import * as Input from "./FileInput.ts";
import * as Parents from "./ResourceParentClient.ts";
import * as Restarts from "./RestartWaiter.ts";

const showFiles = Render.tableAnswer(
  Runtime.ManagedFileList,
  ["FILE", "TARGET", "SIZE", "EXECUTABLE", "REVISION"],
  (l) => l.files,
  (f) => [f.id, f.target, Bytes.format(f.bytes), f.executable ? "yes" : "-", String(f.revision)],
);

const showFile = Render.answer(Runtime.ManagedFile, (f) => [
  `${f.id} ${f.target} (revision ${f.revision})`,
]);
const showFileJson = Render.answer(Runtime.ManagedFile, () => []);

const showContent = Effect.fn("Managed.showContent")(function* (file: Runtime.ManagedFile) {
  if (yield* Settings.Json) return yield* showFileJson(file);
  yield* (yield* Render.Interactive)
    ? Render.out(Render.program(file.content))
    : Console.log(file.content);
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

const executableFlag = Flag.Boolean("executable").pipe(
  Flag.withDescription("Mode 0755 rather than 0644 (--no-executable to undo)"),
  Flag.optional,
);

const showAndNote = (file: Runtime.ManagedFile) =>
  showFile(file).pipe(Effect.andThen(Restarts.note({ unitId: file.unitId }, "files")));

export const managed = Res.group(
  "managed-file",
  "Manage the files alloco writes into a unit before every start",
  [
    Res.readCmd(
      "list",
      "List the files alloco writes into a unit before every start",
      { unit: Args.unitFlag },
      (api, { unit }) => api.storage.listManagedFiles({ params: { unitId: unit } }),
      showFiles,
    ),
    Res.readCmd(
      "show",
      "Print a managed file's content: its saved template before variable replacement",
      { file: fileId },
      (api, { file }) =>
        Effect.flatMap(Parents.unitOf(api, file), (unit) => managedFile(api, unit, file)),
      showContent,
    ),
    Command.make(
      "create",
      {
        unit: Args.unitFlag,
        target: Args.argument(
          "target",
          Runtime.ManagedFileCreate.fields.target,
          "Absolute path inside the container",
        ),
        content: Input.fileArgument(
          "content",
          "Local template. Write {{NAME}} for a variable or \\{{ for literal {{",
        ),
        executable: executableFlag,
      },
      ({ unit, target, content, executable }) =>
        Effect.flatMap(Input.text(content), (text) =>
          Calls.send((api) =>
            api.storage.createManagedFile({
              params: { unitId: unit },
              payload: { target, content: text, ...Args.some("executable", executable) },
            }),
          ),
        ).pipe(Effect.flatMap(showAndNote)),
    ).pipe(
      Command.withDescription("Have alloco write a file into the container before every start"),
    ),
    Command.make(
      "edit",
      {
        file: fileId,
        content: Input.fileArgument("content", "Local file holding the new content").pipe(
          Argument.optional,
        ),
        executable: executableFlag,
        revision: Args.revision,
      },
      ({ file, content, executable, revision }) =>
        Effect.gen(function* () {
          if (Option.isNone(content) && Option.isNone(executable)) {
            return yield* usage("pass new content or --executable");
          }
          const text = yield* Effect.transposeOption(Option.map(content, Input.text));
          const edited = yield* Calls.send((api) =>
            Effect.flatMap(basis(api, file, revision), ({ unitId, based }) =>
              api.storage.updateManagedFile({
                params: { unitId, fileId: file },
                payload: { ...Args.pickSome({ content: text, executable }), revision: based },
              }),
            ),
          );
          yield* showAndNote(edited);
        }),
    ).pipe(Command.withDescription("Change a managed file's content or mode")),
    Command.make("delete", { file: fileId, revision: Args.revision }, ({ file, revision }) =>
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
    ).pipe(Command.withDescription("Stop writing a managed file")),
  ],
);

const showPatches = Render.tableAnswer(
  Runtime.KeyPatchList,
  ["TARGET", "FORMAT", "KEYS", "REVISION"],
  (l) => l.patches,
  (p) => [
    p.target,
    p.format,
    Arr.join(
      Arr.map(p.entries, (e) => `${e.key}=${String(e.value)}`),
      ", ",
    ),
    String(p.revision),
  ],
);

const showPatch = Render.answer(Runtime.KeyPatch, (p) => [
  `${p.target}: ${p.entries.length} keys (revision ${p.revision})`,
]);

const decodeLiteral = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Union([Schema.Finite, Schema.Boolean, Schema.String])),
);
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

const patchRevision = (api: Client.V1, unit: Ids.UnitId, target: string) =>
  Effect.map(api.storage.listKeyPatches({ params: { unitId: unit } }), (list) =>
    Option.match(
      Arr.findFirst(list.patches, (patch) => patch.target === target),
      { onNone: () => null, onSome: (patch) => patch.revision },
    ),
  );

export const keyPatch = Res.group(
  "key-patch",
  "Manage format-preserving key patches for a unit's config files",
  [
    Res.readCmd(
      "list",
      "List key patches applied to a unit's config files",
      { unit: Args.unitFlag },
      (api, { unit }) => api.storage.listKeyPatches({ params: { unitId: unit } }),
      showPatches,
    ),
    Res.sendCmd(
      "set",
      "Keep these keys set in a file, written format-preserving before every start; replaces the file's patch",
      {
        unit: Args.unitFlag,
        target: patchTarget,
        format: Flag.Literals("format", Runtime.PatchFormat.literals).pipe(
          Flag.withDescription("How the file is written"),
        ),
        entries,
        revision: Args.revision,
      },
      (api, { unit, target, format, entries: kept, revision }) =>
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
      showPatch,
    ),
    Res.deleteCmd(
      "delete",
      "Stop patching a file",
      { unit: Args.unitFlag, target: patchTarget, revision: Args.revision },
      (api, { unit, target, revision }) =>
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
      ({ target }) => [`deleted the key patch on ${target}`, { target }],
    ),
  ],
);
