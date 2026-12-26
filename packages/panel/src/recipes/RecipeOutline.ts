import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";

import { EXPOSURE_LABELS } from "../projects/serverPortDraft.ts";
import { Badge } from "../ui/Badge.ts";
import { Button, PlainButton } from "../ui/Button.ts";
import { Dialog, type DialogParts } from "../ui/Dialog.ts";
import { plural } from "../ui/format.ts";
import { Glide } from "../ui/Glide.ts";
import { Group } from "../ui/Group.ts";
import { Icon, type IconName } from "../ui/Icons.ts";
import {
  type EditorView,
  isFormed,
  type NewItem,
  pathOfSheet,
  plainSheet,
  RecipeEditorMessage as Message,
  type Sheet,
} from "./recipeEditorModel.ts";
import { portExposureOf } from "./recipeExposure.ts";
import { AsYaml, RefusedEdit, SheetFields } from "./RecipeFields.ts";
import { recipeFieldId } from "./recipeFocus.ts";
import {
  isGenerated,
  STEP_KINDS,
  stepKindOf,
  variableNamesOf,
  variableTypeOf,
} from "./recipeParts.ts";
import { isKnown } from "./recipeSchema.ts";
import {
  getIn,
  isCovered,
  type Json,
  keptOf,
  keyOf,
  lineOf,
  listAt,
  mapAt,
  type Path,
  textAt,
} from "./recipeText.ts";
import {
  cpuText,
  KIND_LABELS,
  kindOf,
  labelOf,
  memoryText,
  readinessSummaryOf,
  STEP_LABELS,
  stepNameOf,
  stepSummaryOf,
  TYPE_LABELS,
  variableSummaryOf,
} from "./recipeWords.ts";

type H = Html.H<Message>;

const MISFIT =
  "The YAML holds something other than fields here, so the form cannot show them. Change it in the YAML.";

type RowLook = "mono" | "muted" | "lines";

const LOOKS: Readonly<Record<RowLook, string>> = {
  mono: "font-mono text-xs",
  muted: "text-muted-foreground",
  lines: "whitespace-pre-line",
};

const Row = <const B extends View.Children<Message> = []>(
  h: H,
  editor: EditorView,
  options: {
    readonly key?: string;
    readonly label: string;
    readonly named?: boolean;
    readonly value: string;
    readonly look?: RowLook;
    readonly detail?: string | undefined;
    readonly command?: boolean;
    readonly badges?: B;
    readonly path: Path;
    /** Other parts the row also opens. */
    readonly also?: ReadonlyArray<Path>;
    readonly onOpen: Message;
  },
) => {
  const { path, look } = options;
  const problems = [path, ...(options.also ?? [])].flatMap(editor.problemsUnder);
  const [first, ...rest] = problems;
  return h.li.key(options.key ?? keyOf(path)).children(
    PlainButton(h)
      .class(
        "flex min-h-14 w-full items-center gap-3 px-4 py-2.5 text-left focus-ring-inset hover:bg-muted/40 active:bg-muted/60",
        first !== undefined && "bg-destructive/5",
      )
      .attrs({ "data-row": keyOf(path) })
      .on("click", options.onOpen)
      .children(
        h.span
          .class("flex min-w-0 flex-1 flex-col gap-0.5 sm:flex-row sm:items-center sm:gap-4")
          .children(
            h.span
              .class(
                "shrink-0 text-sm sm:w-44 sm:truncate",
                options.named === true
                  ? "font-mono text-xs wrap-anywhere"
                  : "text-muted-foreground",
              )
              .children(options.label),
            " ",
            h.span
              .class("flex min-w-0 flex-1 flex-col")
              .children(
                h.span
                  .class("truncate text-sm")
                  .children(
                    look === undefined
                      ? options.value
                      : h.span.class(LOOKS[look]).children(options.value),
                  ),
                options.detail === undefined || options.detail === ""
                  ? null
                  : h.span
                      .class(
                        "truncate text-xs text-muted-foreground",
                        options.command === true && "font-mono",
                      )
                      .children(options.detail),
                first === undefined
                  ? null
                  : h.span
                      .class("text-xs text-destructive-foreground")
                      .children(
                        first.message,
                        rest.length === 0
                          ? null
                          : h.span
                              .class("sr-only")
                              .children(`. ${rest.map(({ message }) => message).join(". ")}`),
                      ),
              ),
          ),
        options.badges === undefined
          ? null
          : h.span.class("flex shrink-0 items-center gap-1 max-sm:hidden").children(options.badges),
        rest.length === 0
          ? null
          : Badge(h, { variant: "destructive", size: "sm" })
              .attr("aria-hidden", "true")
              .children(plural(problems.length, "problem")),
        Icon(h, "chevronRight", "size-4 shrink-0 text-muted-foreground"),
      ),
  );
};

const AddRow = (
  h: H,
  options: {
    readonly list: string;
    readonly icon?: IconName;
    readonly label: string;
    readonly onPress: Message;
  },
) =>
  h.li.key(`add:${options.list}`).children(
    PlainButton(h)
      .class(
        "flex min-h-11 w-full items-center gap-2 px-4 text-left text-sm text-muted-foreground focus-ring-inset hover:bg-muted/40 hover:text-foreground",
      )
      .attrs({ "data-add": options.list })
      .on("click", options.onPress)
      .children(Icon(h, options.icon ?? "plus", "size-4"), options.label),
  );

const Empty = (h: H, text: string) =>
  h.li.key("empty").class("px-4 py-3 text-sm text-muted-foreground").children(text);

const Rows = <const C extends View.Children<Message>>(
  h: H,
  editor: EditorView,
  lists: ReadonlyArray<string>,
  children: C,
) =>
  Glide(h, {
    content: h.ul.class("flex flex-col divide-y"),
    rows: true,
    children: [
      ...lists
        .flatMap((list) => editor.problemsUnder([list]).filter(({ path }) => path.length === 1))
        .map(({ path, message }) =>
          h.li
            .key(`problem:${keyOf(path)}:${message}`)
            .id(recipeFieldId(path))
            .attr("tabindex", "-1")
            .class(
              "bg-destructive/5 px-4 py-2.5 text-sm text-destructive-foreground focus-ring-inset",
            )
            .children(message),
        ),
      ...children,
    ],
  });

const add = (kind: NewItem) => Message.AddedItem({ kind });
const open = (sheet: Sheet) => Message.OpenedSheet({ sheet });

const RecipeGroup = (h: H, editor: EditorView) => {
  const { root } = editor;
  const name = textAt(root, ["name"]);
  const notes = textAt(root, ["notes"]).trim();
  const command = listAt(root, ["runtime", "cmd"]);
  const architectures = listAt(root, ["architectures"]).map(String);
  const kind = kindOf(root);
  return Group(h, {
    id: h.id("recipe"),
    label: "Recipe",
    children: [
      Rows(
        h,
        editor,
        [],
        [
          Row(h, editor, {
            label: "Name",
            path: ["name"],
            also: [["slug"], ["icon"], ["kind"], ["description"]],
            value: name === "" ? "Not named yet" : name,
            ...(name === "" ? { look: "muted" } : {}),
            detail: textAt(root, ["description"]),
            badges: [
              Badge(h, { variant: kind === "game" ? "game" : "service", size: "sm" }).children(
                KIND_LABELS[kind],
              ),
            ],
            onOpen: open(plainSheet("about")),
          }),
          notes === ""
            ? null
            : Row(h, editor, {
                label: "Notes",
                path: ["notes"],
                value: notes,
                look: "lines",
                onOpen: open(plainSheet("about")),
              }),
          Row(h, editor, {
            label: "Container",
            path: ["runtime"],
            value: textAt(root, ["runtime", "image"]) || "No image yet",
            look: "mono",
            detail: command.length === 0 ? "Runs the image's own command" : lineOf(command),
            command: command.length > 0,
            onOpen: open(plainSheet("container")),
          }),
          Row(h, editor, {
            label: "Resources",
            path: ["limits"],
            also: [["architectures"]],
            value: `${cpuText(getIn(root, ["limits", "cpuMillis"]))}, ${memoryText(getIn(root, ["limits", "memoryMiB"]))}`,
            detail:
              architectures.length === 0
                ? "Runs on any node"
                : `Only on ${architectures.join(" and ")}`,
            onOpen: open(plainSheet("resources")),
          }),
          Row(h, editor, {
            label: "Ready when",
            path: ["readiness"],
            value: readinessSummaryOf(root),
            onOpen: open(plainSheet("ready")),
          }),
        ],
      ),
    ],
  });
};

const VariablesGroup = (h: H, editor: EditorView) => {
  const { root, readOnly } = editor;
  const names = variableNamesOf(root);
  return Group(h, {
    id: h.id("variables"),
    icon: "braces",
    title: "Variables",
    count: `${names.length}`,
    children: [
      Rows(
        h,
        editor,
        ["variables"],
        [
          ...names.map((name) => {
            const variable = mapAt(root, ["variables", name]);
            const help = textAt(variable, ["description"]);
            const summary = variableSummaryOf(variable);
            return Row(h, editor, {
              label: name,
              named: true,
              path: ["variables", name],
              value: help === "" ? summary : help,
              detail: help === "" ? undefined : summary,
              badges: [
                Badge(h, { variant: "outline", size: "sm" }).children(
                  TYPE_LABELS[variableTypeOf(variable)],
                ),
                isGenerated(variable)
                  ? Badge(h, { variant: "info", size: "sm" }).children("Generated")
                  : variable["secret"] === true
                    ? Badge(h, { variant: "secondary", size: "sm" }).children("Secret")
                    : null,
                variable["required"] === true
                  ? Badge(h, { variant: "warning", size: "sm" }).children("Needed")
                  : null,
              ],
              onOpen: open(plainSheet("variable", name)),
            });
          }),
          readOnly
            ? names.length === 0
              ? Empty(h, "No variables.")
              : null
            : AddRow(h, {
                list: "variables",
                label:
                  names.length === 0
                    ? "Add a variable people set when they make a server"
                    : "Add variable",
                onPress: add("variable"),
              }),
        ],
      ),
    ],
  });
};

const volumeDetail = (volume: Json) => {
  const size = textAt(volume, ["sizeGiB"]);
  return `${textAt(volume, ["name"])}${size === "" ? "" : `, ${size} GiB offered`}`;
};

const StorageGroup = (h: H, editor: EditorView) => {
  const { root, readOnly } = editor;
  const ports = listAt(root, ["ports"]);
  const volumes = listAt(root, ["volumes"]);
  const files = listAt(root, ["managedFiles"]);
  return Group(h, {
    id: h.id("storage"),
    icon: "storage",
    title: "Ports and storage",
    children: [
      Rows(
        h,
        editor,
        ["ports", "volumes", "managedFiles"],
        [
          ...ports.map((port, index) => {
            const exposure = portExposureOf(root, port);
            return Row(h, editor, {
              label: "Port",
              path: ["ports", index],
              value: `${textAt(port, ["name"]) || "unnamed"} ${textAt(port, ["containerPort"]) || "…"}/${textAt(port, ["protocol"]) || "tcp"}`,
              look: "mono",
              badges: [
                Badge(h, { variant: exposure === "http" ? "web" : "outline", size: "sm" }).children(
                  EXPOSURE_LABELS[exposure],
                ),
              ],
              onOpen: open(plainSheet("port", index)),
            });
          }),
          ...volumes.map((volume, index) =>
            Row(h, editor, {
              label: "Volume",
              path: ["volumes", index],
              value: textAt(volume, ["target"]) || "Not mounted yet",
              look: "mono",
              detail: volumeDetail(volume),
              onOpen: open(plainSheet("volume", index)),
            }),
          ),
          ...files.map((file, index) =>
            Row(h, editor, {
              label: "File",
              path: ["managedFiles", index],
              value: textAt(file, ["target"]) || "New file",
              look: "mono",
              detail: "Overwritten before each start",
              onOpen: open(plainSheet("file", index)),
            }),
          ),
          ...(readOnly
            ? ports.length + volumes.length + files.length === 0
              ? [Empty(h, "No ports, volumes or files.")]
              : []
            : [
                AddRow(h, { list: "ports", label: "Add port", onPress: add("port") }),
                AddRow(h, {
                  list: "volumes",
                  icon: "storage",
                  label: "Add volume",
                  onPress: add("volume"),
                }),
                AddRow(h, {
                  list: "managedFiles",
                  icon: "file",
                  label: "Add a file written before each start",
                  onPress: add("file"),
                }),
              ]),
        ],
      ),
    ],
  });
};

const InstallGroup = (h: H, editor: EditorView) => {
  const { root, readOnly } = editor;
  const steps = listAt(root, ["install"]);
  return Group(h, {
    id: h.id("install"),
    icon: "download",
    title: "Install",
    count: `${steps.length}`,
    children: [
      Rows(
        h,
        editor,
        ["install", "update", "reinstall"],
        [
          ...steps.map((step, index) => {
            const kind = stepKindOf(step);
            return Row(h, editor, {
              label: `${index + 1}. ${stepNameOf(step, index)}`,
              path: ["install", index],
              value: stepSummaryOf(step),
              look: "mono",
              badges: [
                Badge(h, { variant: "outline", size: "sm" }).children(
                  kind === null ? "YAML" : STEP_LABELS[kind],
                ),
              ],
              onOpen: open(plainSheet("step", index)),
            });
          }),
          readOnly
            ? steps.length === 0
              ? Empty(h, "No install steps.")
              : null
            : AddRow(h, {
                list: "install",
                label: steps.length === 0 ? "Add a step that downloads the server" : "Add step",
                onPress: open(plainSheet("add-step")),
              }),
        ],
      ),
    ],
  });
};

const KeptGroup = (h: H, editor: EditorView) => {
  const { root } = editor;
  const kept = keptOf(root);
  return kept.length === 0
    ? null
    : Group(h, {
        id: h.id("kept"),
        icon: "code",
        title: "Only in the YAML",
        count: `${kept.length}`,
        children: [
          Rows(
            h,
            editor,
            [],
            kept.map((path) =>
              Row(h, editor, {
                label: labelOf(root, path),
                path,
                value: keyOf(path),
                look: "mono",
                detail: isKnown(root, path)
                  ? "The form keeps its value but does not show it. Open the YAML to change it."
                  : "Not part of the recipe format.",
                onOpen: Message.PickedMode({ mode: "yaml" }),
              }),
            ),
          ),
        ],
      });
};

export const RecipeOutline = (h: H, editor: EditorView) =>
  h.div
    .key("outline")
    .class("flex w-full flex-col gap-7 phone:gap-6")
    .children(
      RecipeGroup(h, editor),
      VariablesGroup(h, editor),
      StorageGroup(h, editor),
      InstallGroup(h, editor),
      KeptGroup(h, editor),
    );

const titleOf = (root: Json, { kind, at }: Sheet) => {
  switch (kind) {
    case "about":
      return "About";
    case "container":
      return "Container";
    case "resources":
      return "Resources";
    case "ready":
      return "Ready when";
    case "add-step":
      return "Add an install step";
    case "variable":
      return `Variable ${at}`;
    case "port":
      return `Port ${textAt(root, ["ports", Number(at), "name"])}`.trim();
    case "volume":
      return `Volume ${textAt(root, ["volumes", Number(at), "name"])}`.trim();
    case "file":
      return textAt(root, ["managedFiles", Number(at), "target"]) || "New file";
    case "step":
      return stepNameOf(getIn(root, ["install", Number(at)]), Number(at));
  }
};

const StepChoices = (h: H) =>
  h.div
    .key("add-step")
    .class("flex flex-col gap-3")
    .children(
      h.p.class("text-sm text-muted-foreground").children("What should this step do?"),
      h.div.class("flex flex-col gap-2 sm:flex-row sm:flex-wrap").children(
        STEP_KINDS.map((kind) =>
          h.span
            .key(kind)
            .class("contents")
            .children(
              Button(h, {
                onPress: add(kind),
                children: [Icon(h, "plus"), STEP_LABELS[kind]],
              }),
            ),
        ),
      ),
    );

/** Problems the sheet has no field for, such as a key the format does not know. */
const OtherProblems = (h: H, editor: EditorView, path: Path) => {
  const others = editor.problemsUnder(path).filter((problem) => !isCovered(problem.path));
  return others.length === 0
    ? null
    : h.ul
        .key("others")
        .class("mt-4 flex flex-col gap-1 rounded-lg border border-destructive/30 px-3 py-2 text-xs")
        .children(
          others.map(({ path: at, message }) =>
            h.li
              .key(`${keyOf(at)}:${message}`)
              .children(
                h.span.class("font-mono").children(keyOf(at)),
                " ",
                h.span.class("text-destructive-foreground").children(message),
              ),
          ),
        );
};

const SheetBody = (h: H, editor: EditorView, dialog: DialogParts, sheet: Sheet) =>
  sheet.kind === "add-step" ? StepChoices(h) : SheetFields(h, editor, dialog, sheet);

export const RecipeSheet = (h: H, editor: EditorView, sheet: Sheet, shown: boolean) =>
  Dialog(h, {
    key: "sheet",
    side: "right",
    open: shown,
    title: titleOf(editor.root, sheet),
    onClose: Message.ClosedSheet(),
    body: (dialog) => [
      h.div
        .key("fields")
        .class("flex flex-col gap-4")
        .children(
          RefusedEdit(h, editor.refused),
          editor.readOnly || isFormed(editor.root, sheet)
            ? SheetBody(h, editor, dialog, sheet)
            : AsYaml(h, MISFIT),
        ),
      OtherProblems(h, editor, pathOfSheet(sheet)),
    ],
    footer: () => [
      Button(h, { variant: "default", onPress: Message.ClosedSheet(), children: ["Done"] }),
    ],
  });
