import { Files } from "@alloco/contract";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Mount, UiSchema } from "effect/ui";

import { stringsIn } from "../browser/jsonText.ts";
import { plural } from "../ui/format.ts";
import { isWritable, movesInto, nameOf } from "./filePaths.ts";

/** Never plain text, which the editor would take as typing. */
const ENTRIES = "application/x-alloco-entries";

export const DragSignal = UiSchema.TaggedEnum({
  Started: { paths: Schema.Array(Schema.String) },
  Over: { folder: Schema.NullOr(Schema.String), row: Schema.Boolean },
  Ended: {},
  DroppedEntries: { paths: Schema.Array(Schema.String), folder: Schema.String },
  DroppedFiles: {
    folder: Schema.String,
    files: Schema.Array(Schema.instanceOf(File)),
    skipped: Schema.Boolean,
  },
});
type DragSignal = typeof DragSignal.Type;

const DragRules = {
  mounts: Files.FileRoots.fields.mounts,
  enabled: Schema.Boolean,
};
type DragRules = { readonly [Key in keyof typeof DragRules]: (typeof DragRules)[Key]["Type"] };

const closest = (event: DragEvent, selector: string) =>
  event.target instanceof Element ? event.target.closest<HTMLElement>(selector) : null;

const carries = (event: DragEvent, type: string) =>
  event.dataTransfer?.types.includes(type) === true;

const isOverText = (event: DragEvent) => closest(event, "[contenteditable=true]") !== null;

/** The browser's own drag picture is the whole row. */
const label = (transfer: DataTransfer, paths: ReadonlyArray<string>) => {
  const ghost = document.createElement("div");
  ghost.className =
    "fixed -top-20 left-0 max-w-64 truncate rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground";
  ghost.textContent = paths.length === 1 ? nameOf(paths[0] ?? "") : plural(paths.length, "item");
  document.body.append(ghost);
  transfer.setDragImage(ghost, -12, -8);
  requestAnimationFrame(() => ghost.remove());
};

/** A browser hands a dropped folder over as an empty file. */
const filesOf = (transfer: DataTransfer) => {
  const items = [...transfer.items].filter(({ kind }) => kind === "file");
  const files = items.filter((item) => item.webkitGetAsEntry()?.isDirectory !== true);
  return {
    files: files.flatMap((item) => item.getAsFile() ?? []),
    skipped: files.length < items.length,
  };
};

const attach = (
  root: HTMLElement,
  rules: () => DragRules,
  emit: (signal: DragSignal) => void,
): AbortController => {
  const listeners = new AbortController();
  const { signal } = listeners;
  let dragged: ReadonlyArray<string> = [];
  let over: string | null = null;
  const report = (folder: string | null, row = false) => {
    if (folder === over) return;
    over = folder;
    emit(DragSignal.Over({ folder, row }));
  };
  const finish = () => {
    if (dragged.length === 0 && over === null) return;
    dragged = [];
    over = null;
    emit(DragSignal.Ended());
  };
  const targetOf = (event: DragEvent) => {
    const zone = closest(event, "[data-drop]");
    const folder = zone?.dataset["drop"];
    const { mounts, enabled } = rules();
    if (!enabled || zone === null || folder === undefined) return null;
    const effect = carries(event, "Files")
      ? isWritable(mounts, folder)
        ? ("copy" as const)
        : null
      : carries(event, ENTRIES) && movesInto(mounts, dragged, folder) !== null
        ? ("move" as const)
        : null;
    return effect === null
      ? null
      : { folder, effect, row: zone.getAttribute("role") === "treeitem" };
  };
  root.addEventListener(
    "dragstart",
    (event) => {
      const source = closest(event, "[data-drag]")?.dataset["drag"];
      if (source === undefined || event.dataTransfer === null) return;
      dragged = stringsIn(source);
      event.dataTransfer.effectAllowed = "move";
      event.dataTransfer.setData(ENTRIES, "");
      label(event.dataTransfer, dragged);
      emit(DragSignal.Started({ paths: dragged }));
    },
    { signal },
  );
  root.addEventListener(
    "dragover",
    (event) => {
      if (event.dataTransfer === null || (carries(event, "Files") && isOverText(event))) return;
      const target = targetOf(event);
      report(target?.folder ?? null, target?.row ?? false);
      if (target === null && !carries(event, "Files")) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = target?.effect ?? "none";
    },
    { signal },
  );
  root.addEventListener(
    "dragleave",
    (event) => {
      if (!(event.relatedTarget instanceof Node && root.contains(event.relatedTarget)))
        report(null);
    },
    { signal },
  );
  root.addEventListener(
    "drop",
    (event) => {
      if (event.dataTransfer === null || (carries(event, "Files") && isOverText(event))) return;
      const target = targetOf(event);
      const paths = dragged;
      if (target !== null || carries(event, "Files")) event.preventDefault();
      if (target?.effect === "copy")
        emit(DragSignal.DroppedFiles({ folder: target.folder, ...filesOf(event.dataTransfer) }));
      if (target?.effect === "move")
        emit(DragSignal.DroppedEntries({ paths, folder: target.folder }));
      finish();
    },
    { signal },
  );
  // A row removed while it is dragged never reports the end from inside the workspace.
  root.ownerDocument.addEventListener("dragend", finish, { signal });
  return listeners;
};

/** Reads `data-drag` and `data-drop` off the rows below it, so a drag needs one set of listeners. */
export const FileDragging = Mount.makeStream(
  "FileDragging",
  { args: DragRules },
  (root: HTMLElement, first, changes) =>
    Stream.callback<DragSignal>((queue) =>
      Effect.gen(function* () {
        let rules: DragRules = first;
        yield* Effect.acquireRelease(
          Effect.sync(() =>
            attach(
              root,
              () => rules,
              (signal) => Queue.offerUnsafe(queue, signal),
            ),
          ),
          (listeners) => Effect.sync(() => listeners.abort()),
        );
        yield* Stream.runForEach(changes, (next) =>
          Effect.sync(() => {
            rules = next;
          }),
        );
      }),
    ),
);
