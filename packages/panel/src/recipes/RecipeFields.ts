import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import { Field, Input } from "effect/ui/kit";

import { FileTextEditor } from "../files/FileTextEditor.ts";
import { TEMPLATE_HINT } from "../files/unitManagedFileDraft.ts";
import type { Navigation } from "../navigation/Navigation.ts";
import { EXPOSURE_LABELS, Exposure } from "../projects/serverPortDraft.ts";
import { Button, PlainButton } from "../ui/Button.ts";
import { Callout } from "../ui/Callout.ts";
import { cn } from "../ui/cn.ts";
import type { DialogParts } from "../ui/Dialog.ts";
import { exactLabel } from "../ui/exactLabel.ts";
import { Fold } from "../ui/Fold.ts";
import { LabelledCheckbox, Pills } from "../ui/FormRows.ts";
import { Glide } from "../ui/Glide.ts";
import { ICON_FACE, IconRadio } from "../ui/IconRadio.ts";
import { Icon } from "../ui/Icons.ts";
import { RECIPE_GLYPHS, RECIPE_MARKS, RecipeTile } from "../ui/recipeIcons.ts";
import { SelectField } from "../ui/SelectField.ts";
import { FIELD_LABEL, INPUT } from "../ui/TextField.ts";
import { ValueList } from "../ui/ValueList.ts";
import {
  type EditorView,
  RecipeEditorMessage as Message,
  type Sheet,
} from "./recipeEditorModel.ts";
import { recipeFieldId } from "./recipeFocus.ts";
import { KIND_LABELS, kindOf, READINESS_LABELS, stepNameOf, TYPE_LABELS } from "./recipeLabels.ts";
import {
  declaredPortsOf,
  isGenerated,
  portExposureOf,
  READINESS,
  readinessOf,
  readinessTimeoutOf,
  readinessTimeoutPath,
  setGenerated,
  setPortNumber,
  setReadinessTimeout,
  setReadinessType,
  setVariableType,
  stepKindOf,
  VARIABLE_TYPES,
  variableNamesOf,
  variableTypeOf,
} from "./recipeParts.ts";
import { boundsAt, choicesAt, defaultAt, helpAt } from "./recipeSchema.ts";
import {
  fitsAt,
  getIn,
  isLineCommand,
  type Json,
  keyOf,
  lineOf,
  listAt,
  numberOrText,
  type Op,
  type Path,
  remove,
  set,
  textAt,
} from "./recipeText.ts";

type H = Html.H<Message>;
type Node = View.Content<Message, Navigation> | null;

const GRID = "grid gap-4 sm:grid-cols-2";
const HINT = "text-xs text-pretty text-muted-foreground";
const ERROR = "text-xs wrap-anywhere text-destructive-foreground";

const MISFIT = "The YAML holds something else above this field. Change it in the YAML.";
const SPANS_LINES =
  "This value spans lines or holds a carriage return, so this field cannot show it as it is. Change it in the YAML.";

const edit = (path: Path, ops: ReadonlyArray<Op>) => Message.Edited({ path, ops });

const OpenYaml = (h: H, className?: string) =>
  Button(h, {
    size: "sm",
    variant: "ghost",
    ...(className === undefined ? {} : { className }),
    onPress: Message.PickedMode({ mode: "yaml" }),
    children: [Icon(h, "code"), "Open YAML"],
  });

export const AsYaml = (h: H, reason: string) =>
  h.div
    .class("flex flex-wrap items-center gap-2 rounded-md border border-dashed px-3 py-2 text-xs")
    .children(
      h.span.class("min-w-0 flex-1 text-muted-foreground").children(reason),
      OpenYaml(h, "ml-auto"),
    );

export const RefusedEdit = (h: H, refused: string | null) =>
  refused === null
    ? null
    : h.div.key("refused").children(
        Callout(h, {
          tone: "danger",
          raised: true,
          title: "The form cannot make this edit",
          children: [refused],
          actions: [OpenYaml(h)],
        }),
      );

const fitsControl = (text: string, multiline = false) =>
  !text.includes("\r") && (multiline || !text.includes("\n"));

const Slot = <const C extends View.Children<Message, Navigation>>(
  h: H,
  editor: EditorView,
  options: { readonly key: string; readonly path: Path; readonly className?: string | undefined },
  children: C,
) =>
  h.div
    .key(options.key)
    .id(recipeFieldId(options.path))
    .class(cn("flex min-w-0 flex-col gap-2", options.className))
    .attr("data-path", keyOf(options.path))
    .children(
      !editor.readOnly && !fitsAt(editor.root, options.path) ? AsYaml(h, MISFIT) : children,
    );

const rangeHint = ({ min, max }: ReturnType<typeof boundsAt>) =>
  min !== undefined && max !== undefined && max <= 100_000
    ? `From ${min.toLocaleString("en")} to ${max.toLocaleString("en")}.`
    : undefined;

interface TextExtra {
  readonly hint?: string | undefined;
  readonly placeholder?: string | undefined;
  readonly mono?: boolean;
  readonly number?: boolean;
  /** Emptying it removes the key, rather than leaving it empty for a problem to point at. */
  readonly optional?: boolean;
  readonly multiline?: boolean;
  readonly fixed?: boolean;
  /** Set on the field that takes focus when the sheet opens. */
  readonly focus?: DialogParts | undefined;
  readonly className?: string | undefined;
  readonly shown?: string;
  readonly error?: string | null;
  readonly onType?: (typed: string) => Message;
  readonly onLeave?: Message;
  readonly opsOf?: (value: Json | undefined) => ReadonlyArray<Op>;
}

interface TextSpec extends TextExtra {
  readonly kind: "text";
  readonly key: string;
  readonly path: Path;
  readonly label: string;
}

interface CheckSpec {
  readonly kind: "check";
  readonly key: string;
  readonly path: Path;
  readonly label: string;
  readonly checked?: boolean;
  readonly className?: string | undefined;
  readonly opsOf?: (checked: boolean) => ReadonlyArray<Op>;
}

interface ChoiceSpec {
  readonly kind: "choice";
  readonly key: string;
  readonly path: Path;
  readonly label: string;
  readonly hint?: string | undefined;
  readonly options: ReadonlyArray<{ readonly value: string; readonly label: string }>;
  readonly value: string;
  readonly opsOf: (value: string) => ReadonlyArray<Op>;
}

interface CodeSpec {
  readonly kind: "code";
  readonly path: Path;
  readonly label: string;
  readonly name: string;
  readonly hint: string;
  readonly filename: string;
  readonly templated?: boolean;
  readonly className: string;
}

type FieldSpec =
  | TextSpec
  | CheckSpec
  | ChoiceSpec
  | CodeSpec
  | { readonly kind: "pair"; readonly key: string; readonly items: ReadonlyArray<FieldSpec | null> }
  | {
      readonly kind: "stack";
      readonly key: string;
      readonly items: ReadonlyArray<FieldSpec | null>;
    }
  | { readonly kind: "remove"; readonly label: string }
  | { readonly kind: "custom"; readonly render: () => Node };

const textField = (key: string, path: Path, label: string, extra?: TextExtra): TextSpec => ({
  kind: "text",
  key,
  path,
  label,
  ...extra,
});

const checkField = (
  key: string,
  path: Path,
  label: string,
  extra?: Omit<CheckSpec, "kind" | "key" | "path" | "label">,
): CheckSpec => ({ kind: "check", key, path, label, ...extra });

const choiceField = (
  key: string,
  path: Path,
  label: string,
  extra: Omit<ChoiceSpec, "kind" | "key" | "path" | "label">,
): ChoiceSpec => ({ kind: "choice", key, path, label, ...extra });

const pair = (key: string, ...items: ReadonlyArray<FieldSpec | null>): FieldSpec => ({
  kind: "pair",
  key,
  items,
});

const custom = (render: () => Node): FieldSpec => ({ kind: "custom", render });

const renderText = (h: H, editor: EditorView, spec: TextSpec) => {
  const { path, number = false, multiline = false, mono = false } = spec;
  const error = spec.error === undefined ? editor.problemAt(path) : spec.error;
  const range = number ? rangeHint(boundsAt(editor.root, path)) : undefined;
  const hint = [spec.hint, range].filter((part) => part !== undefined).join(" ");
  const text = spec.shown ?? textAt(editor.root, path);
  const readOnly = editor.readOnly || spec.fixed === true;
  const typed = (value: string) => {
    if (spec.onType !== undefined) return spec.onType(value);
    const next =
      value === "" && spec.optional === true ? undefined : number ? numberOrText(value) : value;
    return edit(path, spec.opsOf === undefined ? [set(path, next)] : spec.opsOf(next));
  };
  const attrs = {
    "data-slot": multiline ? "textarea" : "input",
    placeholder: spec.placeholder,
    readonly: readOnly ? "" : undefined,
    autocapitalize: "none",
    spellcheck: multiline && !mono ? undefined : "false",
  };
  const input = spec.focus === undefined ? h.input : spec.focus.initialFocus(h.input);
  const { onLeave } = spec;
  return Slot(h, editor, spec, [
    Field(h, {
      key: `field:${spec.key}`,
      props: { invalid: error !== null, described: hint !== "" && error === null },
      view: (field) =>
        field.root(h.div.class("flex w-full min-w-0 flex-col gap-1.5")).children(
          field.label(h.label.class(FIELD_LABEL)).children(spec.label),
          !readOnly && !fitsControl(text, multiline)
            ? AsYaml(h, SPANS_LINES)
            : multiline
              ? field.control(
                  h.textarea
                    .class(
                      cn(
                        INPUT,
                        "field-sizing-content h-auto min-h-16 py-2 pointer-coarse:h-auto",
                        mono && "font-mono desk:text-xs",
                      ),
                    )
                    .value(text)
                    .on("input", ({ value }) => typed(value))
                    .attrs(attrs),
                )
              : Input(h, {
                  element: field.control(
                    (onLeave === undefined
                      ? input
                      : input
                          .on("blur", onLeave)
                          .on("keydown", ({ key }) => (key === "Enter" ? onLeave : undefined))
                    )
                      .class(cn(INPUT, mono && "font-mono desk:text-xs"))
                      .attrs({
                        ...attrs,
                        type: "text",
                        inputmode: number ? "numeric" : undefined,
                        autocomplete: "off",
                      }),
                  ),
                  props: { value: text },
                  onUpdate: ({ value }) => typed(value),
                }),
          error === null
            ? hint === ""
              ? null
              : field.description(h.p.class(HINT)).children(hint)
            : (field.error(h.p.class(ERROR))?.children(error) ?? null),
        ),
    }),
  ]);
};

const renderCheck = (h: H, editor: EditorView, spec: CheckSpec) => {
  const { path } = spec;
  const error = editor.problemAt(path);
  return Slot(h, editor, { key: spec.key, path, className: cn("gap-1", spec.className) }, [
    LabelledCheckbox(h, {
      key: `box:${spec.key}`,
      label: spec.label,
      className: "min-h-8",
      disabled: editor.readOnly,
      checked: spec.checked ?? getIn(editor.root, path) === true,
      onToggle: (checked) =>
        edit(path, spec.opsOf?.(checked) ?? [set(path, checked ? true : undefined)]),
    }),
    error === null ? null : h.p.class(ERROR).children(error),
  ]);
};

const renderChoice = (h: H, editor: EditorView, spec: ChoiceSpec) => {
  const error = editor.problemAt(spec.path);
  return Slot(h, editor, spec, [
    SelectField(h, {
      key: `select:${spec.key}`,
      props: {
        label: spec.label,
        labelLook: "plain",
        options: spec.options,
        value: spec.value,
        disabled: editor.readOnly,
        ...(spec.hint === undefined || error !== null ? {} : { hint: spec.hint }),
      },
      onEmit: { Picked: ({ value }) => edit(spec.path, spec.opsOf(value)) },
    }),
    error === null ? null : h.p.class(ERROR).children(error),
  ]);
};

const renderCode = (h: H, editor: EditorView, spec: CodeSpec) => {
  const { path } = spec;
  const text = textAt(editor.root, path);
  const error = editor.problemAt(path);
  const note = `${recipeFieldId(path)}-note`;
  return Slot(h, editor, { key: "code", path }, [
    h.span.class(FIELD_LABEL).attr("aria-hidden", "true").children(spec.label),
    !editor.readOnly && !fitsControl(text, true)
      ? AsYaml(h, SPANS_LINES)
      : h.div
          .class(
            "flex min-h-24 resize-y flex-col overflow-hidden rounded-lg border border-input editor-dense focus-within:border-ring focus-within:ring-3 focus-within:ring-ring/35",
            spec.className,
          )
          .children(
            FileTextEditor(h, {
              key: "editor",
              props: {
                text,
                filename: spec.filename,
                label: spec.name,
                describedBy: note,
                refusals: editor.refusals,
                readOnly: editor.readOnly,
                ...(spec.templated === true ? { templated: true } : {}),
              },
              onEmit: {
                Edited: ({ text: typed }) => edit(path, [set(path, typed)]),
                ChangedHistory: () => undefined,
                ChangedMatches: () => undefined,
                RequestedSave: () => Message.ClickedReview(),
                RequestedFind: () => undefined,
              },
            }),
          ),
    h.p
      .id(note)
      .class(error === null ? HINT : ERROR)
      .children(error ?? spec.hint),
  ]);
};

const renderSpec = (h: H, editor: EditorView, spec: FieldSpec | null): Node => {
  if (spec === null) return null;
  switch (spec.kind) {
    case "text":
      return renderText(h, editor, spec);
    case "check":
      return renderCheck(h, editor, spec);
    case "choice":
      return renderChoice(h, editor, spec);
    case "code":
      return renderCode(h, editor, spec);
    case "pair":
      return h.div
        .key(spec.key)
        .class(GRID)
        .children(spec.items.map((item) => renderSpec(h, editor, item)));
    case "stack":
      return h.div
        .key(spec.key)
        .class("flex flex-col")
        .children(spec.items.map((item) => renderSpec(h, editor, item)));
    case "remove":
      return editor.readOnly
        ? null
        : h.div.key("remove").children(
            Button(h, {
              size: "sm",
              variant: "destructive",
              onPress: Message.RemovedItem(),
              children: [Icon(h, "trash"), spec.label],
            }),
          );
    case "custom":
      return spec.render();
  }
};

const renderSection = (
  h: H,
  editor: EditorView,
  key: string,
  specs: ReadonlyArray<FieldSpec | null>,
) =>
  Glide(h, {
    key,
    content: h.div.class("flex flex-col gap-4"),
    children: specs.map((spec) => renderSpec(h, editor, spec)),
  });

const slugFrom = (name: string) =>
  name
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 63);

const ICON_GRID = "grid grid-cols-6 gap-1 sm:grid-cols-8";

const IconPart = (h: H, editor: EditorView) => {
  const { root } = editor;
  const path = ["icon"];
  const error = editor.problemAt(path);
  const icon = textAt(root, path);
  const words = { slug: textAt(root, ["slug"]), name: textAt(root, ["name"]) };
  const picked = [...RECIPE_GLYPHS, ...RECIPE_MARKS].find(([id]) => id === icon);
  const group = h.id("recipe-icon");
  const status = h.id("recipe-icon-status");
  const radio = (id: string | null, label: string) =>
    IconRadio(h, {
      key: id ?? "suggested",
      group,
      label,
      checked: id === null ? !("icon" in root) : id === icon,
      disabled: editor.readOnly,
      className: "relative h-11 w-full",
      onPick: edit(path, [set(path, id ?? undefined)]),
      face: [
        h.span
          .class(ICON_FACE)
          .children(
            RecipeTile(
              h,
              words,
              id,
              cn("size-9", id === null && "border border-dashed border-muted-foreground"),
            ),
          ),
      ],
    });
  return Slot(h, editor, { key: "icon", path }, [
    h.span.class(FIELD_LABEL).attr("aria-hidden", "true").children("Icon"),
    h.div
      .class("flex flex-col gap-1")
      .attrs({
        role: "radiogroup",
        "aria-label": "Icon",
        "aria-describedby": status,
        "aria-invalid": error === null ? undefined : "true",
      })
      .children(
        h.div.class(ICON_GRID).children(
          radio(null, "Suggested from the name"),
          RECIPE_GLYPHS.map(([id, label]) => radio(id, label)),
        ),
        Fold(h, {
          key: "marks",
          open: editor.marks,
          onToggle: (open) => Message.ToggledMarks({ open }),
          head: (trigger) => [
            trigger(
              PlainButton(h).class(
                "touch-target flex min-h-9 items-center gap-1.5 self-start rounded-sm text-xs text-muted-foreground focus-ring hover:text-foreground pointer-coarse:min-h-11",
              ),
            ).children(
              Icon(
                h,
                "chevronRight",
                cn(
                  "size-3.5 duration-200 ease-panel motion-safe:transition-transform",
                  editor.marks && "rotate-90",
                ),
              ),
              "Built-in recipe icons",
            ),
          ],
          children: [
            h.div
              .class(ICON_GRID, "p-1")
              .children(RECIPE_MARKS.map(([id, label]) => radio(id, label))),
          ],
        }),
      ),
    h.p
      .id(status)
      .class(error === null ? HINT : ERROR)
      .children(
        error ??
          picked?.[1] ??
          (icon === ""
            ? "Suggested from the name"
            : `The panel does not have an icon named "${icon}", so it shows the suggested one.`),
      ),
  ]);
};

const aboutSpecs = (h: H, editor: EditorView, dialog: DialogParts): ReadonlyArray<FieldSpec> => {
  const { root, slugFixed } = editor;
  return [
    pair(
      "names",
      textField("name", ["name"], "Name", {
        placeholder: "Paper",
        focus: editor.jump === null ? dialog : undefined,
        opsOf: (value) => {
          const name = typeof value === "string" ? value : "";
          const slug = textAt(root, ["slug"]);
          const follows = !slugFixed && (slug === "" || slug === slugFrom(textAt(root, ["name"])));
          return [set(["name"], name), ...(follows ? [set(["slug"], slugFrom(name))] : [])];
        },
      }),
      textField("slug", ["slug"], "ID", {
        mono: true,
        fixed: slugFixed,
        placeholder: "paper",
        hint: slugFixed
          ? "Duplicate the recipe to give it another ID."
          : "Used in links and the CLI. It follows the name until you change it.",
      }),
    ),
    custom(() => IconPart(h, editor)),
    choiceField("kind", ["kind"], "Kind", {
      hint: helpAt(root, ["kind"]),
      value: kindOf(root),
      options: choicesAt(root, ["kind"]).map((value) => ({
        value,
        label: KIND_LABELS[value === "app" ? "app" : "game"],
      })),
      opsOf: (next) => [set(["kind"], next)],
    }),
    textField("description", ["description"], "Description", {
      multiline: true,
      optional: true,
      placeholder: "What is it, and what is it for?",
    }),
    textField("notes", ["notes"], "Notes", {
      multiline: true,
      optional: true,
      hint: "One per line. Shown to whoever creates a server from this recipe.",
      placeholder: "What should people know before and after it starts?",
    }),
  ];
};

const containerSpecs = (h: H, editor: EditorView): ReadonlyArray<FieldSpec> => {
  const { root } = editor;
  const cmdPath = ["runtime", "cmd"];
  const args = listAt(root, cmdPath);
  const consolePath = ["runtime", "console"];
  const signalPath = ["runtime", "stopSignal"];
  return [
    textField("image", ["runtime", "image"], "Image", {
      mono: true,
      placeholder: "eclipse-temurin:25-jre",
      hint: helpAt(root, ["runtime", "image"]),
    }),
    isLineCommand(args) || editor.readOnly
      ? textField("cmd", cmdPath, "Command", {
          mono: true,
          hint: "Leave blank to use the image's command. Quote arguments that contain spaces.",
          placeholder: "java -jar server.jar",
          shown: editor.typed.command ?? lineOf(args),
          onType: (line) => Message.TypedCommand({ line }),
          onLeave: Message.LeftCommand(),
        })
      : custom(() =>
          Slot(h, editor, { key: "cmd", path: cmdPath }, [
            h.span.class(FIELD_LABEL).children("Command"),
            AsYaml(
              h,
              "An argument here spans lines or is not text, so one line cannot show it. Change it in the YAML.",
            ),
          ]),
        ),
    textField("workingDir", ["runtime", "workingDir"], "Working folder", {
      optional: true,
      mono: true,
      placeholder: "The image's own",
    }),
    pair(
      "user",
      textField("uid", ["runtime", "user", "uid"], "Runs as user ID", { number: true, mono: true }),
      textField("gid", ["runtime", "user", "gid"], "Group ID", { number: true, mono: true }),
    ),
    checkField("console", consolePath, "People can type commands into its console", {
      checked: (getIn(root, consolePath) ?? defaultAt(root, consolePath)) === true,
    }),
    pair(
      "stop",
      choiceField("signal", signalPath, "Stop signal", {
        hint: helpAt(root, signalPath),
        value: textAt(root, signalPath) || "default",
        options: [
          { value: "default", label: "The image's own" },
          ...choicesAt(root, signalPath).map((value) => ({ value, label: value })),
        ],
        opsOf: (next) => [set(signalPath, next === "default" ? undefined : next)],
      }),
      textField("grace", ["runtime", "stopGraceSeconds"], "Time to stop, in seconds", {
        optional: true,
        number: true,
        placeholder: "10",
        hint: "After this time, Alloco forces the server to stop.",
      }),
    ),
  ];
};

const LIMITS = {
  cpuMillis: {
    label: "CPU",
    steps: [250, 500, 1000, 1500, 2000, 3000, 4000, 6000, 8000, 12_000, 16_000],
    text: (millis: number) => `${millis / 1000} ${millis === 1000 ? "CPU" : "CPUs"}`,
  },
  memoryMiB: {
    label: "Memory",
    steps: [256, 512, 768, 1024, 1536, 2048, 3072, 4096, 6144, 8192, 12_288, 16_384],
    text: (mib: number) => (mib >= 1024 ? `${mib / 1024} GiB` : `${mib} MiB`),
  },
} as const;

const limitSpec = (editor: EditorView, field: keyof typeof LIMITS): ChoiceSpec => {
  const { label, steps, text } = LIMITS[field];
  const path = ["limits", field];
  const value = getIn(editor.root, path);
  const fallback = defaultAt(editor.root, path);
  const shown = [value, fallback].find((each) => typeof each === "number") ?? steps[0];
  const offered = [...new Set<number>([...steps, Number(shown)])].toSorted((a, b) => a - b);
  return choiceField(field, path, label, {
    hint: value === undefined ? "The format's default." : undefined,
    value: `${shown}`,
    options: offered.map((each) => ({ value: `${each}`, label: text(each) })),
    opsOf: (next) => [set(path, Number(next))],
  });
};

const ARCHITECTURES = {
  amd64: "Intel and AMD (amd64)",
  arm64: "ARM, such as a Raspberry Pi (arm64)",
} as const;

const resourceSpecs = (h: H, editor: EditorView): ReadonlyArray<FieldSpec> => {
  const all = Object.keys(ARCHITECTURES);
  const listed = listAt(editor.root, ["architectures"]).map(String);
  const now = listed.length === 0 ? all : listed;
  return [
    pair("limits", limitSpec(editor, "cpuMillis"), limitSpec(editor, "memoryMiB")),
    textField("pids", ["limits", "pidsLimit"], "Processes", {
      optional: true,
      number: true,
      placeholder: `${defaultAt(editor.root, ["limits", "pidsLimit"]) ?? ""}`,
      className: "sm:max-w-1/2",
    }),
    custom(() =>
      Slot(h, editor, { key: "architectures", path: ["architectures"] }, [
        h.div
          .class("flex flex-col gap-1")
          .attrs({ role: "group", "aria-label": "Runs on" })
          .children(
            h.span.class(FIELD_LABEL).attr("aria-hidden", "true").children("Runs on"),
            Object.entries(ARCHITECTURES).map(([arch, label]) =>
              LabelledCheckbox(h, {
                key: arch,
                label,
                className: "min-h-8",
                disabled: editor.readOnly,
                checked: now.includes(arch),
                onToggle: (checked) => {
                  const next = all.filter((each) => (each === arch ? checked : now.includes(each)));
                  return edit(
                    ["architectures"],
                    [
                      next.length === all.length || next.length === 0
                        ? remove(["architectures"])
                        : set(["architectures"], next),
                    ],
                  );
                },
              }),
            ),
          ),
      ]),
    ),
  ];
};

const readySpecs = (editor: EditorView): ReadonlyArray<FieldSpec | null> => {
  const { root } = editor;
  const { type } = readinessOf(root);
  const ports = declaredPortsOf(root, true);
  const portPath = ["readiness", "port"];
  const portText = textAt(root, portPath);
  const listed = ports.some(({ number }) => `${number}` === portText);
  return [
    choiceField("type", ["readiness", "type"], "Ready when", {
      hint: "Dependent servers wait for this check to pass.",
      value: type,
      options: READINESS.map((value) => ({ value, label: READINESS_LABELS[value] })),
      opsOf: (next) => setReadinessType(root, READINESS.find((each) => each === next) ?? "running"),
    }),
    type === "console"
      ? textField("line", ["readiness", "doneLine"], "Line", {
          mono: true,
          placeholder: "Done (5.2s)! For help, type",
          hint: "Text in the console output that signals the server is ready.",
        })
      : null,
    type === "tcp" || type === "http"
      ? pair(
          "port",
          choiceField("number", portPath, "Port", {
            hint: ports.length === 0 ? "Add a TCP port to the recipe first." : undefined,
            value: portText,
            options: [
              ...ports.map(({ name, number, protocol }) => ({
                value: `${number}`,
                label: `${name || "Port"} (${number}/${protocol})`,
              })),
              ...(listed || portText === ""
                ? []
                : [{ value: portText, label: `${portText}, not one of the ports` }]),
            ],
            opsOf: (next) => [set(portPath, Number(next))],
          }),
          type === "http"
            ? textField("page", ["readiness", "path"], "Page", { mono: true, placeholder: "/" })
            : null,
        )
      : null,
    type === "running"
      ? null
      : textField("timeout", readinessTimeoutPath(root), "Give up after, in seconds", {
          number: true,
          hint: "After this timeout, Alloco sends a notification and dependent servers start anyway.",
          placeholder: "300",
          className: "sm:max-w-1/2",
          shown: readinessTimeoutOf(root),
          opsOf: (value) =>
            setReadinessTimeout(
              root,
              typeof value === "number" || typeof value === "string" ? `${value}` : "",
            ),
        }),
  ];
};

const NO_DEFAULT = "unset";

const optionsFit = (variable: Json | undefined) =>
  listAt(variable, ["options"]).every((each) => typeof each === "string" && fitsControl(each));

const defaultSpec = (
  h: H,
  editor: EditorView,
  path: Path,
  variable: Json | undefined,
): FieldSpec | null => {
  const type = variableTypeOf(variable);
  const value = getIn(variable, ["default"]);
  if (isGenerated(variable) || getIn(variable, ["secret"]) === true) return null;
  if (type === "choice" && !editor.readOnly && !optionsFit(variable))
    return custom(() =>
      Slot(h, editor, { key: "default", path }, [
        h.span.class(FIELD_LABEL).children("Default"),
        AsYaml(h, "The options are edited in the YAML, so the default is chosen there too."),
      ]),
    );
  if (type === "boolean" || type === "choice") {
    const current = textAt(variable, ["default"]);
    const offered = [
      ...new Set(
        type === "boolean" ? ["true", "false"] : listAt(variable, ["options"]).map(String),
      ),
    ];
    const nameOf = (each: string) =>
      type === "boolean" ? (each === "true" ? "Yes" : "No") : exactLabel(each);
    return choiceField("default", path, "Default", {
      value: value === undefined ? NO_DEFAULT : `=${current}`,
      options: [
        { value: NO_DEFAULT, label: "No default" },
        ...offered.map((each) => ({ value: `=${each}`, label: nameOf(each) })),
        ...(value === undefined || offered.includes(current)
          ? []
          : [{ value: `=${current}`, label: `${exactLabel(current)}, not one of the options` }]),
      ],
      opsOf: (next) => [set(path, next === NO_DEFAULT ? undefined : next.slice(1))],
    });
  }
  return textField("default", path, "Default", {
    optional: true,
    multiline: editor.typed.long,
    mono: true,
    placeholder: type === "integer" ? "7" : "None",
  });
};

const OptionsPart = (h: H, editor: EditorView, path: Path, variable: Json | undefined) => {
  const saved = listAt(variable, ["options"]).map(String);
  const error = editor.problemAt(path);
  return Slot(h, editor, { key: "options", path }, [
    editor.readOnly
      ? h.div
          .class("flex flex-col gap-1.5")
          .children(
            h.span.class(FIELD_LABEL).children("Options"),
            h.p.class("font-mono text-sm").children(saved.map(exactLabel).join(", ") || "None"),
          )
      : optionsFit(variable)
        ? ValueList(h, {
            key: "rows",
            props: {
              label: "Options",
              noun: "option",
              exact: true,
              values: editor.typed.options ?? saved,
              problems: [],
            },
            onEmit: { Changed: ({ values }) => Message.ChangedOptions({ rows: values }) },
          })
        : h.div
            .class("flex flex-col gap-1.5")
            .children(
              h.span.class(FIELD_LABEL).children("Options"),
              AsYaml(
                h,
                "An option here spans lines or is not text, so a list cannot show it as it is. Change the options and the default in the YAML.",
              ),
            ),
    error === null ? null : h.p.class(ERROR).children(error),
  ]);
};

const variableSpecs = (
  h: H,
  editor: EditorView,
  dialog: DialogParts,
  name: string,
): ReadonlyArray<FieldSpec | null> => {
  const at = (...rest: ReadonlyArray<string>): Path => ["variables", name, ...rest];
  const variable = getIn(editor.root, at());
  const type = variableTypeOf(variable);
  const generated = isGenerated(variable);
  const typed = editor.typed.name ?? name;
  const taken = typed !== name && variableNamesOf(editor.root).includes(typed);
  return [
    pair(
      "names",
      textField("name", at(), "Name", {
        mono: true,
        hint: "The environment variable the server reads.",
        shown: typed,
        focus: editor.jump === null ? dialog : undefined,
        ...(taken ? { error: `Another variable is called ${typed}.` } : {}),
        onType: (next) => Message.TypedName({ name: next.replace(/[^A-Za-z0-9_]/gu, "_") }),
        onLeave: Message.LeftName(),
      }),
      choiceField("type", at("type"), "Type", {
        value: type,
        options: VARIABLE_TYPES.map((value) => ({ value, label: TYPE_LABELS[value] })),
        opsOf: (next) =>
          setVariableType(at(), VARIABLE_TYPES.find((each) => each === next) ?? "string"),
      }),
    ),
    textField("help", at("description"), "Help", {
      multiline: true,
      optional: true,
      placeholder: "Shown when someone makes a server.",
    }),
    type === "choice" ? custom(() => OptionsPart(h, editor, at("options"), variable)) : null,
    type === "integer"
      ? pair(
          "bounds",
          textField("min", at("min"), "Lowest", {
            optional: true,
            number: true,
            placeholder: "No limit",
          }),
          textField("max", at("max"), "Highest", {
            optional: true,
            number: true,
            placeholder: "No limit",
          }),
        )
      : null,
    defaultSpec(h, editor, at("default"), variable),
    {
      kind: "stack",
      key: "checks",
      items: [
        generated ? null : checkField("required", at("required"), "Needed to make a server"),
        type === "string"
          ? checkField("secret", at("secret"), "Secret: stored encrypted and hidden", {
              opsOf: (checked) => [
                set(at("secret"), checked ? true : undefined),
                remove(at(checked ? "default" : "generate")),
              ],
            })
          : null,
        type === "string"
          ? checkField("generate", at("generate"), "Generate a random value for each new server", {
              checked: generated,
              opsOf: (checked) => setGenerated(at(), checked),
            })
          : null,
      ],
    },
    generated
      ? textField("length", at("generate", "length"), "Length", {
          number: true,
          hint: "Letters and digits.",
          className: "sm:max-w-1/2",
        })
      : null,
    { kind: "remove", label: `Remove ${name}` },
  ];
};

const portSpecs = (h: H, editor: EditorView, index: number): ReadonlyArray<FieldSpec> => {
  const { root } = editor;
  const at = (...rest: ReadonlyArray<string>): Path => ["ports", index, ...rest];
  const port = getIn(root, at());
  const exposure = portExposureOf(root, port);
  const protocol = textAt(port, ["protocol"]) || "tcp";
  const problem = editor.problemAt(at("exposure")) ?? editor.problemAt(at("http"));
  const expose = (value: string): ReadonlyArray<Op> => [
    ...(getIn(port, ["http"]) === undefined ? [] : [remove(at("http"))]),
    set(at("exposure"), value),
  ];
  return [
    pair(
      "names",
      textField("name", at("name"), "Name", { mono: true, placeholder: "game" }),
      textField("number", at("containerPort"), "Number", {
        number: true,
        mono: true,
        placeholder: "25565",
        opsOf: (value) => setPortNumber(root, index, value ?? ""),
      }),
    ),
    choiceField("protocol", at("protocol"), "Protocol", {
      value: protocol,
      options: choicesAt(root, at("protocol")).map((value) => ({
        value,
        label: value.toUpperCase(),
      })),
      opsOf: (next) => [
        set(
          at("protocol"),
          next === defaultAt(root, at("protocol")) && getIn(port, ["protocol"]) === undefined
            ? undefined
            : next,
        ),
        ...(next === "udp" && exposure === "http" ? expose("private") : []),
      ],
    }),
    custom(() =>
      Slot(h, editor, { key: "exposure", path: at("exposure") }, [
        h.span.class(FIELD_LABEL).attr("aria-hidden", "true").children("Default exposure"),
        Pills(h, {
          key: "pills",
          label: "Default exposure",
          value: exposure,
          disabled: editor.readOnly,
          items: Exposure.literals.map((value) => ({
            value,
            label: EXPOSURE_LABELS[value],
            disabled: value === "http" && protocol === "udp",
          })),
          onPick: (value) => edit(at("exposure"), expose(value)),
        }),
        problem === null
          ? exposure === "public"
            ? h.p
                .class(HINT)
                .children("New Server suggests a free public port if one is available.")
            : null
          : h.p.class(ERROR).children(problem),
      ]),
    ),
    { kind: "remove", label: "Remove this port" },
  ];
};

const volumeSpecs = (editor: EditorView, index: number): ReadonlyArray<FieldSpec> => {
  const at = (field: string): Path => ["volumes", index, field];
  return [
    pair(
      "names",
      textField("name", at("name"), "Name", { mono: true, placeholder: "data" }),
      textField("target", at("target"), "Mounted at", { mono: true, placeholder: "/data" }),
    ),
    textField("size", at("sizeGiB"), "Size, in GiB", {
      optional: true,
      number: true,
      placeholder: "10",
      hint: helpAt(editor.root, at("sizeGiB")),
      className: "sm:max-w-1/2",
    }),
    { kind: "remove", label: "Remove this volume" },
  ];
};

const fileSpecs = (editor: EditorView, index: number): ReadonlyArray<FieldSpec> => {
  const at = (field: string): Path => ["managedFiles", index, field];
  const filename = textAt(editor.root, at("target")).split("/").at(-1) || "file.txt";
  return [
    textField("target", at("target"), "Path", {
      mono: true,
      placeholder: "/data/server.properties",
      hint: "Alloco overwrites the whole file before each start.",
    }),
    {
      kind: "code",
      path: at("content"),
      label: "Content",
      name: `Content of ${filename}`,
      hint: TEMPLATE_HINT,
      filename,
      templated: true,
      className: "h-56",
    },
    checkField("executable", at("executable"), "Executable"),
    { kind: "remove", label: "Remove this file" },
  ];
};

interface StepPart extends Pick<TextExtra, "placeholder" | "hint" | "optional" | "number"> {
  readonly key: string;
  readonly label: string;
  readonly check?: boolean;
  readonly wide?: boolean;
}

const STEP_PARTS: Readonly<Record<"github_release" | "steamcmd", ReadonlyArray<StepPart>>> = {
  github_release: [
    { key: "repo", label: "Repository", placeholder: "Anuken/Mindustry" },
    { key: "tag", label: "Release", placeholder: "The latest", optional: true },
    {
      key: "assetPattern",
      label: "File to download",
      placeholder: "^server-release\\.jar$",
      hint: "A regular expression matched against the release's file names. The first match is taken.",
      wide: true,
    },
    { key: "dest", label: "Save as", placeholder: "/data/server.jar", wide: true },
    { key: "extract", label: "Unpack the archive", check: true, wide: true },
  ],
  steamcmd: [
    { key: "appId", label: "Steam app ID", placeholder: "896660", number: true },
    { key: "beta", label: "Beta branch", placeholder: "None", optional: true },
    { key: "installDir", label: "Install into", placeholder: "/data", wide: true },
    { key: "validate", label: "Check every file after downloading", check: true, wide: true },
  ],
};

const stepSpecs = (h: H, editor: EditorView, index: number): ReadonlyArray<FieldSpec | null> => {
  const at = (...rest: ReadonlyArray<string>): Path => ["install", index, ...rest];
  const steps = listAt(editor.root, ["install"]);
  const step = steps[index];
  const kind = stepKindOf(step);
  const name = stepNameOf(step, index);
  const runtime = textAt(step, ["shell", "image"]) === "runtime";
  const mover = (label: string, icon: "arrowUp" | "arrowDown", to: number) =>
    Button(h, {
      size: "sm",
      variant: "ghost",
      disabled: steps[to] === undefined,
      onPress: Message.MovedStep({ to }),
      children: [Icon(h, icon), label],
    });
  return [
    steps.length <= 1
      ? null
      : custom(() =>
          h.div
            .key("moves")
            .class("flex items-center justify-between gap-2")
            .children(
              h.span
                .class("text-xs text-muted-foreground")
                .children(`Step ${index + 1} of ${steps.length}`),
              editor.readOnly
                ? null
                : h.span
                    .class("flex gap-1")
                    .children(
                      mover("Move up", "arrowUp", index - 1),
                      mover("Move down", "arrowDown", index + 1),
                    ),
            ),
        ),
    textField("name", at("name"), "Name", { optional: true, placeholder: `Step ${index + 1}` }),
    kind === "shell"
      ? choiceField("image", at("shell", "image"), "Runs in", {
          hint: runtime ? undefined : "Alloco's installer has curl, jq, unzip and SteamCMD.",
          value: runtime ? "runtime" : "installer",
          options: [
            { value: "installer", label: "The installer" },
            { value: "runtime", label: "The server's own image" },
          ],
          opsOf: (next) => [set(at("shell", "image"), next === "runtime" ? "runtime" : undefined)],
        })
      : null,
    kind === "shell"
      ? {
          kind: "code",
          path: at("shell", "script"),
          label: "Script",
          name: `Script of ${name}`,
          hint: "Runs in the first volume with sh. Read recipe variables from the environment, e.g. $MC_VERSION.",
          filename: "install.sh",
          className: "h-64 desk:h-96",
        }
      : null,
    kind === "github_release" || kind === "steamcmd"
      ? pair(
          kind,
          ...STEP_PARTS[kind].map(({ check, wide, ...part }) =>
            check === true
              ? checkField(part.key, at(kind, part.key), part.label, { className: "sm:col-span-2" })
              : textField(part.key, at(kind, part.key), part.label, {
                  ...part,
                  mono: true,
                  className: wide === true ? "sm:col-span-2" : undefined,
                }),
          ),
        )
      : null,
    kind === null
      ? custom(() => AsYaml(h, "The form does not know this kind of step. Change it in the YAML."))
      : null,
    { kind: "remove", label: `Remove ${name}` },
  ];
};

export const SheetFields = (h: H, editor: EditorView, dialog: DialogParts, { kind, at }: Sheet) => {
  const index = Number(at);
  switch (kind) {
    case "about":
      return renderSection(h, editor, "about", aboutSpecs(h, editor, dialog));
    case "container":
      return renderSection(h, editor, "container", containerSpecs(h, editor));
    case "resources":
      return renderSection(h, editor, "resources", resourceSpecs(h, editor));
    case "ready":
      return renderSection(h, editor, "ready", readySpecs(editor));
    case "variable":
      return renderSection(h, editor, "variable", variableSpecs(h, editor, dialog, `${at}`));
    case "port":
      return renderSection(h, editor, "port", portSpecs(h, editor, index));
    case "volume":
      return renderSection(h, editor, "volume", volumeSpecs(editor, index));
    case "file":
      return renderSection(h, editor, "file", fileSpecs(editor, index));
    case "step":
      return renderSection(h, editor, "step", stepSpecs(h, editor, index));
    case "add-step":
      return null;
  }
};
