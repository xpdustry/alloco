/**
 * The recipe form's fields. They read plain values from the draft and write small edits into its
 * text. Limits, help and defaults come from the format's JSON Schema; the words are ours.
 */
import { useEffect, useId, useRef, useState, type ReactNode } from "react";

import { same } from "../api/seen.ts";
import { PortExposure } from "../projects/PortExposure.tsx";
import { fieldsOf, recipeExposure } from "../projects/recipeFacts.ts";
import { Button } from "../ui/Button.tsx";
import { Callout } from "../ui/Callout.tsx";
import { cn } from "../ui/cn.ts";
import { CodeArea } from "../ui/CodeArea.tsx";
import { TEMPLATE_HINT } from "../ui/codeTemplates.ts";
import { Disclosure } from "../ui/Disclosure.tsx";
import { Checkbox, Field, FormLabel, Input, Select, Textarea } from "../ui/Field.tsx";
import { IconRadio } from "../ui/IconRadio.tsx";
import { Icon } from "../ui/Icons.tsx";
import { exactLabel } from "../ui/options.ts";
import { ValueList } from "../ui/ValueList.tsx";
import {
  argsOf,
  fitsAt,
  getIn,
  isLineCommand,
  keyOf,
  lineOf,
  listAt,
  numberOrText,
  remove,
  rename,
  set,
  textAt,
  type Json,
  type Path,
} from "./draft.ts";
import { RECIPE_ICONS, suggestedArt } from "./icons.ts";
import { fieldIdOf, useEditor } from "./model.ts";
import {
  declaredPortsOf,
  isGenerated,
  listEdit,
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
  type ReadinessType,
} from "./parts.ts";
import { RecipeArtTile } from "./RecipeIcon.tsx";
import { boundsAt, choicesAt, defaultAt, helpAt } from "./schema.ts";
import { KIND_LABELS, kindOf, READINESS_LABELS, stepNameOf, TYPE_LABELS } from "./words.ts";

// ---------------------------------------------------------------------------------------------
// Building blocks

const grid = "grid gap-4 sm:grid-cols-2";

/** A value only the YAML can show or change. */
export function AsYaml({ reason }: { readonly reason: string }) {
  const editor = useEditor();
  return (
    <div className="flex flex-wrap items-center gap-2 rounded-md border border-dashed px-3 py-2 text-xs">
      <span className="min-w-0 flex-1 text-muted-foreground">{reason}</span>
      <Button size="sm" variant="ghost" className="ml-auto" onClick={editor.openYaml}>
        <Icon name="code" />
        Open YAML
      </Button>
    </div>
  );
}

/** Why the last form edit was not made, with the way to make it in the YAML. */
export function RefusedEdit() {
  const editor = useEditor();
  if (editor.refused === null) return null;
  return (
    <Callout
      inline
      tone="danger"
      raised
      actions={
        <Button size="sm" variant="ghost" onClick={editor.openYaml}>
          <Icon name="code" />
          Open YAML
        </Button>
      }
    >
      {editor.refused}
    </Callout>
  );
}

const MISFIT = "The YAML holds something else above this field. Change it in the YAML.";
const SPANS_LINES =
  "This value spans lines or holds a carriage return, so this field cannot show it as it is. Change it in the YAML.";

/** A control gives back what it shows: one line holds no line break, and none holds a CR. */
const fitsControl = (text: string, multiline = false) =>
  !text.includes("\r") && (multiline || !text.includes("\n"));

/**
 * Where a field sits, so a problem can open its sheet and focus it. A field holding what the form
 * cannot show points to the YAML instead.
 */
function Slot({
  path,
  className,
  children,
}: {
  readonly path: Path;
  readonly className?: string | undefined;
  readonly children: ReactNode;
}) {
  const editor = useEditor();
  const { jump } = editor;
  const box = useRef<HTMLDivElement>(null);
  // The field a problem's Show names: a sheet opening for it focuses it first.
  const named = jump !== null && keyOf(jump.path) === keyOf(path);
  // oxlint-disable-next-line alloco/no-unreasoned-state-sync -- focuses the named field when its sheet was already open.
  useEffect(() => {
    if (jump === null || keyOf(jump.path) !== keyOf(path)) return;
    const field = box.current?.querySelector<HTMLElement>(
      "input,textarea,button,[contenteditable=true]",
    );
    field?.scrollIntoView({ block: "center" });
    field?.focus({ preventScroll: true });
  }, [jump, path]);
  const misfit = !editor.readOnly && !fitsAt(editor.root, path);
  return (
    <div
      ref={box}
      id={fieldIdOf(path)}
      data-path={keyOf(path)}
      data-autofocus={named || undefined}
      className={cn("flex min-w-0 flex-col gap-2", className)}
    >
      {misfit ? <AsYaml reason={MISFIT} /> : children}
    </div>
  );
}

/** A range worth saying: not one that only keeps a number sane, like a user ID's. */
const rangeHint = (min: number | undefined, max: number | undefined) =>
  min !== undefined && max !== undefined && max <= 100_000
    ? `From ${min.toLocaleString("en")} to ${max.toLocaleString("en")}.`
    : undefined;

const joined = (...parts: ReadonlyArray<string | undefined>) =>
  parts.filter(Boolean).join(" ") || undefined;

function TextField({
  path,
  label,
  hint,
  placeholder,
  mono = false,
  number = false,
  optional = false,
  multiline = false,
  fixed = false,
  first = false,
  className,
  shown,
  onValue,
}: {
  readonly path: Path;
  readonly label: ReactNode;
  readonly hint?: string | undefined;
  readonly placeholder?: string | undefined;
  readonly mono?: boolean;
  readonly number?: boolean;
  /** Emptying it removes the key, rather than leaving it empty for a problem to point at. */
  readonly optional?: boolean;
  /** Text of several lines, in a box that grows with it. */
  readonly multiline?: boolean;
  /** Shown, never edited here. */
  readonly fixed?: boolean;
  /** The sheet's first field: it takes focus when the sheet opens. */
  readonly first?: boolean;
  readonly className?: string | undefined;
  /** What it shows, when that is not the text at its path as it is. */
  readonly shown?: string;
  /** Writes the value itself, when it touches more than its own key. */
  readonly onValue?: (value: Json | undefined) => void;
}) {
  const editor = useEditor();
  const error = editor.problemAt(path);
  const bounds = number ? boundsAt(editor.root, path) : null;
  const text = shown ?? textAt(editor.root, path);
  const readOnly = editor.readOnly || fixed;
  const write = (typed: string) => {
    const value = typed === "" && optional ? undefined : number ? numberOrText(typed) : typed;
    if (onValue === undefined) editor.change(path, [set(path, value)]);
    else onValue(value);
  };
  return (
    <Slot path={path} className={className}>
      <Field
        label={label}
        hint={joined(hint, bounds === null ? undefined : rangeHint(bounds.min, bounds.max))}
        error={error}
      >
        {(id, described) => {
          if (!readOnly && !fitsControl(text, multiline)) return <AsYaml reason={SPANS_LINES} />;
          const shared = {
            id,
            "aria-describedby": described,
            "aria-invalid": error !== null || undefined,
            "data-autofocus": (first && editor.jump === null) || undefined,
            readOnly,
            placeholder,
            // Prose is checked for spelling; names, paths and values are not.
            spellCheck: multiline && !mono ? undefined : false,
            value: text,
          };
          return multiline ? (
            <Textarea
              {...shared}
              className={cn(
                "field-sizing-content min-h-16",
                mono ? "font-mono desk:text-xs" : "font-sans desk:text-sm",
              )}
              onChange={(event) => write(event.target.value)}
            />
          ) : (
            <Input
              {...shared}
              inputMode={number ? "numeric" : undefined}
              autoComplete="off"
              className={cn(mono && "font-mono desk:text-xs")}
              onChange={(event) => write(event.target.value)}
            />
          );
        }}
      </Field>
    </Slot>
  );
}

function CheckField({
  path,
  label,
  checked,
  onChange,
}: {
  readonly path: Path;
  readonly label: ReactNode;
  /** Whether the key is on, when that is more than `true` being written there. */
  readonly checked?: boolean;
  readonly onChange?: (checked: boolean) => void;
}) {
  const editor = useEditor();
  const error = editor.problemAt(path);
  const errorId = `${fieldIdOf(path)}-error`;
  return (
    <Slot path={path} className="gap-1">
      <Checkbox
        label={label}
        // The labelled row is the target, so it grows to 44 px on touch.
        className="min-h-8 pointer-coarse:min-h-11"
        disabled={editor.readOnly}
        aria-invalid={error !== null || undefined}
        aria-describedby={error === null ? undefined : errorId}
        checked={checked ?? getIn(editor.root, path) === true}
        onCheckedChange={(next) =>
          onChange === undefined
            ? editor.change(path, [set(path, next ? true : undefined)])
            : onChange(next)
        }
      />
      {error === null ? null : (
        <p id={errorId} className="text-xs text-destructive-foreground">
          {error}
        </p>
      )}
    </Slot>
  );
}

function ChoiceField({
  path,
  label,
  hint,
  options,
  value,
  onChange,
}: {
  readonly path: Path;
  readonly label: ReactNode;
  readonly hint?: string | undefined;
  readonly options: ReadonlyArray<{ readonly value: string; readonly label: string }>;
  readonly value: string;
  readonly onChange: (value: string) => void;
}) {
  const editor = useEditor();
  const error = editor.problemAt(path);
  return (
    <Slot path={path}>
      <Field label={label} hint={hint} error={error}>
        {(id, described) => (
          <Select
            id={id}
            aria-describedby={described}
            aria-invalid={error !== null || undefined}
            disabled={editor.readOnly}
            options={options}
            value={value}
            onValueChange={onChange}
          />
        )}
      </Field>
    </Slot>
  );
}

function Remove({ label, onRemove }: { readonly label: string; readonly onRemove: () => void }) {
  const editor = useEditor();
  if (editor.readOnly) return null;
  return (
    <Button size="sm" variant="destructive" className="self-start" onClick={onRemove}>
      <Icon name="trash" />
      {label}
    </Button>
  );
}

/** Sheets hold a few fields each; on a phone each control gets a full 44 px. */
function Fields({ children }: { readonly children: ReactNode }) {
  return <div className="flex flex-col gap-4">{children}</div>;
}

// ---------------------------------------------------------------------------------------------
// About

const slugOf = (name: string) =>
  name
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 63);

const ICON_GRID = "grid grid-cols-6 gap-1 sm:grid-cols-8";
const GLYPHS = RECIPE_ICONS.filter((each) => "glyph" in each.mark);
const MARKS = RECIPE_ICONS.filter((each) => !("glyph" in each.mark));

function IconField() {
  const editor = useEditor();
  const { root } = editor;
  const group = useId();
  const path = ["icon"];
  const error = editor.problemAt(path);
  const icon = textAt(root, path);
  const picked = RECIPE_ICONS.find((each) => each.id === icon);
  const words = { slug: textAt(root, ["slug"]), name: textAt(root, ["name"]) };
  const radio = (each: (typeof RECIPE_ICONS)[number]) => (
    <IconRadio
      key={each.id}
      name={group}
      label={each.label}
      checked={each.id === icon}
      onPick={() => editor.change(path, [set(path, each.id)])}
      className="h-11"
    >
      <RecipeArtTile art={each} />
    </IconRadio>
  );
  const status =
    picked?.label ??
    (icon === ""
      ? "Suggested from the name"
      : `The panel has no icon named "${icon}", so it shows the suggested one.`);
  return (
    <Slot path={path}>
      <FormLabel>Icon</FormLabel>
      <fieldset
        disabled={editor.readOnly}
        role="radiogroup"
        aria-label="Icon"
        aria-describedby={`${group}-status`}
        aria-invalid={error !== null || undefined}
        className="flex flex-col gap-1"
      >
        <div className={ICON_GRID}>
          <IconRadio
            name={group}
            label="Suggested from the name"
            checked={!("icon" in root)}
            onPick={() => editor.change(path, [set(path, undefined)])}
            className="h-11"
          >
            {/* Dashed, since the same glyph is often in the list as a fixed choice. */}
            <RecipeArtTile
              art={suggestedArt(words)}
              className="border border-dashed border-muted-foreground"
            />
          </IconRadio>
          {GLYPHS.map(radio)}
        </div>
        {/* The built-in recipes' own marks: there for those recipes, folded away for the rest. */}
        <Disclosure.Root defaultOpen={picked !== undefined && !GLYPHS.includes(picked)}>
          <Disclosure.Trigger className="touch-target flex min-h-9 items-center gap-1.5 self-start rounded-sm text-xs text-muted-foreground focus-ring hover:text-foreground pointer-coarse:min-h-11">
            <Icon
              name="chevronRight"
              className="size-3.5 duration-200 ease-panel in-data-[panel-open]:rotate-90 motion-safe:transition-transform"
            />
            Built-in recipe icons
          </Disclosure.Trigger>
          <Disclosure.Panel>
            <div className={cn(ICON_GRID, "pt-1")}>{MARKS.map(radio)}</div>
          </Disclosure.Panel>
        </Disclosure.Root>
      </fieldset>
      <p
        id={`${group}-status`}
        className={cn(
          "text-xs wrap-anywhere",
          error === null ? "text-muted-foreground" : "text-destructive-foreground",
        )}
      >
        {error ?? status}
      </p>
    </Slot>
  );
}

export function AboutFields({ slugFixed }: { readonly slugFixed: boolean }) {
  const editor = useEditor();
  const { root } = editor;
  return (
    <Fields>
      <div className={grid}>
        <TextField
          first
          path={["name"]}
          label="Name"
          placeholder="Paper"
          onValue={(value) => {
            const name = typeof value === "string" ? value : "";
            const slug = textAt(root, ["slug"]);
            const follows = !slugFixed && (slug === "" || slug === slugOf(textAt(root, ["name"])));
            editor.change(
              ["name"],
              [set(["name"], name), ...(follows ? [set(["slug"], slugOf(name))] : [])],
            );
          }}
        />
        <TextField
          path={["slug"]}
          label="ID"
          mono
          fixed={slugFixed}
          placeholder="paper"
          hint={
            slugFixed
              ? "Duplicate the recipe to give it another ID."
              : "Used in links and the CLI. It follows the name until you change it."
          }
        />
      </div>
      <IconField />
      <ChoiceField
        path={["kind"]}
        label="Kind"
        hint={helpAt(root, ["kind"])}
        value={kindOf(root)}
        options={choicesAt(root, ["kind"]).map((each) => ({
          value: each,
          label: KIND_LABELS[each === "app" ? "app" : "game"],
        }))}
        onChange={(next) => editor.change(["kind"], [set(["kind"], next)])}
      />
      <TextField
        multiline
        optional
        path={["description"]}
        label="Description"
        placeholder="What is it, and what is it for?"
      />
      <TextField
        multiline
        optional
        path={["notes"]}
        label="Notes"
        hint="One per line. Shown to whoever creates a server from this recipe."
        placeholder="What should people know before and after it starts?"
      />
    </Fields>
  );
}

// ---------------------------------------------------------------------------------------------
// Container

function CommandField() {
  const editor = useEditor();
  const path = ["runtime", "cmd"];
  const [typed, setTyped] = useState<string | null>(null);
  const error = editor.problemAt(path);
  const args = listAt(editor.root, path);
  const line = isLineCommand(args);
  return (
    <Slot path={path}>
      <Field
        label="Command"
        hint="Leave blank to use the image's command. Quote arguments that contain spaces."
        error={error}
      >
        {(id, described) =>
          line || editor.readOnly ? (
            <Input
              id={id}
              aria-describedby={described}
              aria-invalid={error !== null || undefined}
              readOnly={editor.readOnly}
              autoComplete="off"
              spellCheck={false}
              placeholder="java -jar server.jar"
              className="font-mono desk:text-xs"
              value={typed ?? lineOf(args)}
              onChange={(event) => {
                const text = event.target.value;
                editor.change(path, listEdit(path, args, argsOf(text)));
                setTyped(text);
              }}
              onBlur={() => setTyped(null)}
            />
          ) : (
            <AsYaml reason="An argument here spans lines or is not text, so one line cannot show it. Change it in the YAML." />
          )
        }
      </Field>
    </Slot>
  );
}

export function ContainerFields() {
  const editor = useEditor();
  const { root } = editor;
  const signal = textAt(root, ["runtime", "stopSignal"]);
  return (
    <Fields>
      <TextField
        path={["runtime", "image"]}
        label="Image"
        mono
        placeholder="eclipse-temurin:25-jre"
        hint={helpAt(root, ["runtime", "image"])}
      />
      <CommandField />
      <TextField
        optional
        path={["runtime", "workingDir"]}
        label="Working folder"
        mono
        placeholder="The image's own"
      />
      <div className={grid}>
        <TextField path={["runtime", "user", "uid"]} label="Runs as user ID" number mono />
        <TextField path={["runtime", "user", "gid"]} label="Group ID" number mono />
      </div>
      <CheckField
        path={["runtime", "console"]}
        label="People can type commands into its console"
        checked={
          (getIn(root, ["runtime", "console"]) ?? defaultAt(root, ["runtime", "console"])) === true
        }
      />
      <div className={grid}>
        <ChoiceField
          path={["runtime", "stopSignal"]}
          label="Stop signal"
          hint={helpAt(root, ["runtime", "stopSignal"])}
          value={signal === "" ? "default" : signal}
          options={[
            { value: "default", label: "The image's own" },
            ...choicesAt(root, ["runtime", "stopSignal"]).map((each) => ({
              value: each,
              label: each,
            })),
          ]}
          onChange={(next) =>
            editor.change(
              ["runtime", "stopSignal"],
              [set(["runtime", "stopSignal"], next === "default" ? undefined : next)],
            )
          }
        />
        <TextField
          optional
          number
          path={["runtime", "stopGraceSeconds"]}
          label="Time to stop, in seconds"
          placeholder="10"
          hint="After this time, alloco forces the server to stop."
        />
      </div>
    </Fields>
  );
}

// ---------------------------------------------------------------------------------------------
// Resources

const CPU_STEPS = [250, 500, 1000, 1500, 2000, 3000, 4000, 6000, 8000, 12_000, 16_000];
const MEMORY_STEPS = [256, 512, 768, 1024, 1536, 2048, 3072, 4096, 6144, 8192, 12_288, 16_384];

const stepsWith = (steps: ReadonlyArray<number>, current: Json | undefined) =>
  typeof current === "number" && !steps.includes(current)
    ? [...steps, current].toSorted((a, b) => a - b)
    : steps;

const ARCHITECTURES = {
  amd64: "Intel and AMD (amd64)",
  arm64: "ARM, such as a Raspberry Pi (arm64)",
} as const;

function Limit({
  field,
  label,
  steps,
  text,
}: {
  readonly field: "cpuMillis" | "memoryMiB";
  readonly label: string;
  readonly steps: ReadonlyArray<number>;
  readonly text: (value: number) => string;
}) {
  const editor = useEditor();
  const path = ["limits", field];
  const value = getIn(editor.root, path);
  const fallback = defaultAt(editor.root, path);
  const shown =
    typeof value === "number" ? value : typeof fallback === "number" ? fallback : steps[0];
  return (
    <ChoiceField
      path={path}
      label={label}
      hint={value === undefined ? "The format's default." : undefined}
      value={String(shown)}
      options={stepsWith(steps, shown).map((each) => ({ value: String(each), label: text(each) }))}
      onChange={(next) => editor.change(path, [set(path, Number(next))])}
    />
  );
}

export function ResourceFields() {
  const editor = useEditor();
  const archs = listAt(editor.root, ["architectures"]).map(String);
  const all = Object.keys(ARCHITECTURES);
  return (
    <Fields>
      <div className={grid}>
        <Limit
          field="cpuMillis"
          label="CPU"
          steps={CPU_STEPS}
          text={(millis) => `${millis / 1000} ${millis === 1000 ? "CPU" : "CPUs"}`}
        />
        <Limit
          field="memoryMiB"
          label="Memory"
          steps={MEMORY_STEPS}
          text={(mib) => (mib >= 1024 ? `${mib / 1024} GiB` : `${mib} MiB`)}
        />
      </div>
      <TextField
        optional
        number
        path={["limits", "pidsLimit"]}
        label="Processes"
        placeholder={String(defaultAt(editor.root, ["limits", "pidsLimit"]) ?? "")}
        className="sm:max-w-1/2"
      />
      <Slot path={["architectures"]}>
        <fieldset className="flex flex-col gap-1">
          <legend className="mb-1.5">
            <FormLabel>Runs on</FormLabel>
          </legend>
          {Object.entries(ARCHITECTURES).map(([arch, label]) => (
            <Checkbox
              key={arch}
              label={label}
              // The labelled row is the target, so it grows to 44 px on touch.
              className="min-h-8 pointer-coarse:min-h-11"
              disabled={editor.readOnly}
              checked={archs.length === 0 || archs.includes(arch)}
              onCheckedChange={(checked) => {
                const now = archs.length === 0 ? all : archs;
                const next = checked
                  ? all.filter((each) => each === arch || now.includes(each))
                  : now.filter((each) => each !== arch);
                editor.change(
                  ["architectures"],
                  [
                    next.length === all.length || next.length === 0
                      ? remove(["architectures"])
                      : set(["architectures"], next),
                  ],
                );
              }}
            />
          ))}
        </fieldset>
      </Slot>
    </Fields>
  );
}

// ---------------------------------------------------------------------------------------------
// Ready when

export function ReadyFields() {
  const editor = useEditor();
  const { root } = editor;
  const readiness = readinessOf(root);
  const ports = declaredPortsOf(root, true);
  const timeoutPath = readinessTimeoutPath(root);
  const port = getIn(root, ["readiness", "port"]);
  const portText = textAt(root, ["readiness", "port"]);
  const listed = ports.some((each) => each.number === port);
  return (
    <Fields>
      <ChoiceField
        path={["readiness", "type"]}
        label="Ready when"
        hint="Dependent servers wait for this check to pass."
        value={readiness.type}
        options={READINESS.map((value) => ({ value, label: READINESS_LABELS[value] }))}
        onChange={(next) =>
          editor.change(
            ["readiness"],
            setReadinessType(
              root,
              READINESS.find((each): each is ReadinessType => each === next) ?? "running",
            ),
          )
        }
      />
      {readiness.type === "console" ? (
        <TextField
          path={["readiness", "doneLine"]}
          label="Line"
          mono
          placeholder="Done (5.2s)! For help, type"
          hint="Text in the console output that signals the server is ready."
        />
      ) : null}
      {readiness.type === "tcp" || readiness.type === "http" ? (
        <div className={grid}>
          <ChoiceField
            path={["readiness", "port"]}
            label="Port"
            hint={ports.length === 0 ? "Add a TCP port to the recipe first." : undefined}
            value={portText}
            options={[
              ...ports.map((each) => ({
                value: String(each.number),
                label: `${each.name || "Port"} (${each.number}/${each.protocol})`,
              })),
              ...(listed || portText === ""
                ? []
                : [{ value: portText, label: `${portText}, not one of the ports` }]),
            ]}
            onChange={(next) =>
              editor.change(["readiness", "port"], [set(["readiness", "port"], Number(next))])
            }
          />
          {readiness.type === "http" ? (
            <TextField path={["readiness", "path"]} label="Page" mono placeholder="/" />
          ) : null}
        </div>
      ) : null}
      {readiness.type === "running" ? null : (
        <TextField
          number
          path={timeoutPath}
          label="Give up after, in seconds"
          hint="After this timeout, dependent servers start anyway and alloco raises an alert."
          placeholder="300"
          className="sm:max-w-1/2"
          shown={readinessTimeoutOf(root)}
          onValue={(value) =>
            editor.change(
              timeoutPath,
              setReadinessTimeout(
                root,
                typeof value === "number" ? String(value) : textAt(value, []),
              ),
            )
          }
        />
      )}
    </Fields>
  );
}

// ---------------------------------------------------------------------------------------------
// Variables

function VariableName({
  name,
  onRenamed,
  onClose,
}: {
  readonly name: string;
  readonly onRenamed: (to: string) => void;
  readonly onClose: () => void;
}) {
  const editor = useEditor();
  const [typed, setTyped] = useState(name);
  // Follows a rename without a `key`: replacing the field drops its focus, and the dialog then
  // takes focus for itself a moment later, from whatever is being typed in by then.
  const [named, setNamed] = useState(name);
  if (name !== named) {
    setNamed(name);
    setTyped(name);
  }
  const taken = typed !== name && variableNamesOf(editor.root).includes(typed);
  const path = ["variables", name];
  const error = taken ? `Another variable is called ${typed}.` : editor.problemAt(path);
  const commit = () => {
    if (typed === name || typed === "" || taken) {
      setTyped(name);
      return true;
    }
    if (editor.change(["variables", typed], [rename(["variables"], name, typed)]) !== null) {
      onRenamed(typed);
      return true;
    }
    setTyped(name);
    return false;
  };
  return (
    <Slot path={path}>
      <Field label="Name" hint="The environment variable the server reads." error={error}>
        {(id, described) => (
          <Input
            id={id}
            data-autofocus={editor.jump === null || undefined}
            aria-describedby={described}
            aria-invalid={error !== null || undefined}
            readOnly={editor.readOnly}
            autoComplete="off"
            spellCheck={false}
            className="font-mono desk:text-xs"
            value={typed}
            onChange={(event) => setTyped(event.target.value.replace(/[^A-Za-z0-9_]/gu, "_"))}
            onBlur={commit}
            onKeyDown={(event) => {
              if (event.key === "Enter") commit();
              // Escape keeps the name typed so far, as Done does, then closes the sheet.
              if (event.key === "Escape" && typed !== name) {
                event.preventDefault();
                event.stopPropagation();
                if (commit()) onClose();
              }
            }}
          />
        )}
      </Field>
    </Slot>
  );
}

const NO_DEFAULT = "unset";

const OPTION_LINES =
  "An option here spans lines or is not text, so a list cannot show it as it is. Change the options and the default in the YAML.";

/** Every option is one line of text: a row each, and a list to choose from, show it as it is. */
const optionsFit = (variable: Json | undefined) =>
  listAt(variable, ["options"]).every((each) => typeof each === "string" && fitsControl(each));

function DefaultField({ name }: { readonly name: string }) {
  const editor = useEditor();
  const path = ["variables", name, "default"];
  const variable = getIn(editor.root, ["variables", name]);
  const type = variableTypeOf(variable);
  const value = getIn(variable, ["default"]);
  // A default of several lines gets a box for them, for as long as the sheet is open.
  const [long] = useState(() => typeof value === "string" && value.includes("\n"));
  if (isGenerated(variable) || getIn(variable, ["secret"]) === true) return null;
  // Options a list cannot tell apart, such as one with a line break, are chosen in the YAML.
  if (type === "choice" && !editor.readOnly && !optionsFit(variable))
    return (
      <Slot path={path}>
        <Field label="Default">
          {() => (
            <AsYaml reason="The options are edited in the YAML, so the default is chosen there too." />
          )}
        </Field>
      </Slot>
    );
  if (type === "boolean" || type === "choice") {
    const options = [
      ...new Set(
        type === "boolean" ? ["true", "false"] : listAt(variable, ["options"]).map(String),
      ),
    ];
    const current = textAt(variable, ["default"]);
    return (
      // Options are marked with "=", so none of them, not even one called "none", is "No default".
      // A default that is not one of them stays, and says so.
      <ChoiceField
        path={path}
        label="Default"
        value={value === undefined ? NO_DEFAULT : `=${current}`}
        options={[
          { value: NO_DEFAULT, label: "No default" },
          ...options.map((each) => ({
            value: `=${each}`,
            label: type === "boolean" ? (each === "true" ? "Yes" : "No") : exactLabel(each),
          })),
          ...(value === undefined || options.includes(current)
            ? []
            : [{ value: `=${current}`, label: `${exactLabel(current)}, not one of the options` }]),
        ]}
        onChange={(next) =>
          editor.change(path, [set(path, next === NO_DEFAULT ? undefined : next.slice(1))])
        }
      />
    );
  }
  return (
    <TextField
      optional
      multiline={long}
      path={path}
      label="Default"
      mono
      placeholder={type === "integer" ? "7" : "None"}
    />
  );
}

/** The options as rows, exactly as written: a space is one. An empty row lives only here. */
function OptionRows({
  id,
  describedBy,
  path,
  saved,
}: {
  readonly id: string;
  readonly describedBy: string | undefined;
  readonly path: Path;
  readonly saved: ReadonlyArray<string>;
}) {
  const editor = useEditor();
  const [typed, setTyped] = useState(saved);
  const kept = (rows: ReadonlyArray<string>) => rows.filter((row) => row !== "");
  if (editor.readOnly)
    return <p className="font-mono text-sm">{saved.map(exactLabel).join(", ") || "None"}</p>;
  return (
    <ValueList
      id={id}
      aria-describedby={describedBy}
      label="Options"
      noun="option"
      exact
      values={same(kept(typed), saved) ? typed : saved}
      onChange={(rows) => {
        setTyped(rows);
        if (!same(kept(rows), saved)) editor.change(path, listEdit(path, saved, kept(rows)));
      }}
    />
  );
}

export function VariableFields({
  name,
  onRenamed,
  onRemoved,
  onClose,
}: {
  readonly name: string;
  readonly onRenamed: (to: string) => void;
  readonly onRemoved: () => void;
  readonly onClose: () => void;
}) {
  const editor = useEditor();
  const at = (...rest: ReadonlyArray<string>): Path => ["variables", name, ...rest];
  const variable = getIn(editor.root, ["variables", name]);
  const type = variableTypeOf(variable);
  const generated = isGenerated(variable);
  const options = listAt(variable, ["options"]).map(String);
  const optionsError = editor.problemAt(at("options"));
  // A row holds an option of one line, as text.
  const optionLines = editor.readOnly || optionsFit(variable);
  return (
    <Fields>
      <div className={grid}>
        <VariableName name={name} onRenamed={onRenamed} onClose={onClose} />
        <ChoiceField
          path={at("type")}
          label="Type"
          value={type}
          options={VARIABLE_TYPES.map((value) => ({ value, label: TYPE_LABELS[value] }))}
          onChange={(next) =>
            editor.change(
              at("type"),
              setVariableType(at(), VARIABLE_TYPES.find((each) => each === next) ?? "string"),
            )
          }
        />
      </div>
      <TextField
        multiline
        optional
        path={at("description")}
        label="Help"
        placeholder="Shown when someone makes a server."
      />
      {type === "choice" ? (
        <Slot path={at("options")}>
          <Field label="Options" error={optionsError}>
            {(id, described) =>
              optionLines ? (
                <OptionRows id={id} describedBy={described} path={at("options")} saved={options} />
              ) : (
                <AsYaml reason={OPTION_LINES} />
              )
            }
          </Field>
        </Slot>
      ) : null}
      {type === "integer" ? (
        <div className={grid}>
          <TextField optional path={at("min")} label="Lowest" number placeholder="No limit" />
          <TextField optional path={at("max")} label="Highest" number placeholder="No limit" />
        </div>
      ) : null}
      <DefaultField name={name} />
      <div className="flex flex-col">
        {generated ? null : <CheckField path={at("required")} label="Needed to make a server" />}
        {type === "string" ? (
          <>
            <CheckField
              path={at("secret")}
              label="Secret: stored encrypted and hidden"
              onChange={(checked) =>
                editor.change(at("secret"), [
                  set(at("secret"), checked ? true : undefined),
                  remove(at(checked ? "default" : "generate")),
                ])
              }
            />
            <CheckField
              path={at("generate")}
              label="Generate a random value for each new server"
              checked={generated}
              onChange={(checked) => editor.change(at("generate"), setGenerated(at(), checked))}
            />
          </>
        ) : null}
      </div>
      {generated ? (
        <TextField
          path={at("generate", "length")}
          label="Length"
          number
          hint="Letters and digits."
          className="sm:max-w-1/2"
        />
      ) : null}
      <Remove label={`Remove ${name}`} onRemove={onRemoved} />
    </Fields>
  );
}

// ---------------------------------------------------------------------------------------------
// Ports, volumes and files

export function PortFields({
  index,
  onRemoved,
}: {
  readonly index: number;
  readonly onRemoved: () => void;
}) {
  const editor = useEditor();
  const path = ["ports", index];
  const port = fieldsOf(getIn(editor.root, path));
  const exposure = recipeExposure(editor.root, port);
  const exposurePath = [...path, "exposure"];
  const httpPath = [...path, "http"];
  const problem = editor.problemAt(exposurePath) ?? editor.problemAt(httpPath);
  const setExposure = (value: typeof exposure) => [
    ...(port["http"] === undefined ? [] : [remove(httpPath)]),
    set(exposurePath, value),
  ];
  return (
    <Fields>
      <div className={grid}>
        <TextField path={[...path, "name"]} label="Name" mono placeholder="game" />
        <TextField
          path={[...path, "containerPort"]}
          label="Number"
          number
          mono
          placeholder="25565"
          onValue={(value) =>
            editor.change(
              [...path, "containerPort"],
              setPortNumber(editor.root, index, value ?? ""),
            )
          }
        />
      </div>
      <ChoiceField
        path={[...path, "protocol"]}
        label="Protocol"
        value={
          textAt(editor.root, [...path, "protocol"]) ||
          String(defaultAt(editor.root, [...path, "protocol"]) ?? "tcp")
        }
        options={choicesAt(editor.root, [...path, "protocol"]).map((each) => ({
          value: each,
          label: each.toUpperCase(),
        }))}
        onChange={(next) =>
          editor.change(
            [...path, "protocol"],
            [
              set(
                [...path, "protocol"],
                next === defaultAt(editor.root, [...path, "protocol"]) &&
                  port["protocol"] === undefined
                  ? undefined
                  : next,
              ),
              ...(next === "udp" && exposure === "http" ? setExposure("private") : []),
            ],
          )
        }
      />
      <Slot path={exposurePath}>
        <FormLabel>Default exposure</FormLabel>
        <PortExposure
          label="Default exposure"
          protocol={port["protocol"] === "udp" ? "udp" : "tcp"}
          value={exposure}
          disabled={editor.readOnly}
          onChange={(value) => editor.change(exposurePath, setExposure(value))}
        />
        {problem !== null ? (
          <p className="text-xs text-destructive">{problem}</p>
        ) : exposure === "public" ? (
          <p className="text-xs text-muted-foreground">
            New Server suggests a free public port if one is available.
          </p>
        ) : null}
      </Slot>
      <Remove label="Remove this port" onRemove={onRemoved} />
    </Fields>
  );
}

export function VolumeFields({
  index,
  onRemoved,
}: {
  readonly index: number;
  readonly onRemoved: () => void;
}) {
  const editor = useEditor();
  const path = ["volumes", index];
  return (
    <Fields>
      <div className={grid}>
        <TextField path={[...path, "name"]} label="Name" mono placeholder="data" />
        <TextField path={[...path, "target"]} label="Mounted at" mono placeholder="/data" />
      </div>
      <TextField
        optional
        number
        path={[...path, "sizeGiB"]}
        label="Size, in GiB"
        placeholder="10"
        hint={helpAt(editor.root, [...path, "sizeGiB"])}
        className="sm:max-w-1/2"
      />
      <Remove label="Remove this volume" onRemove={onRemoved} />
    </Fields>
  );
}

const basename = (path: string) => path.split("/").at(-1) || "file.txt";

export function FileFields({
  index,
  onRemoved,
}: {
  readonly index: number;
  readonly onRemoved: () => void;
}) {
  const editor = useEditor();
  const path = ["managedFiles", index];
  const file = getIn(editor.root, path);
  const target = textAt(file, ["target"]);
  const error = editor.problemAt([...path, "content"]);
  return (
    <Fields>
      <TextField
        path={[...path, "target"]}
        label="Path"
        mono
        placeholder="/data/server.properties"
        hint="Alloco overwrites the whole file before each start."
      />
      <Slot path={[...path, "content"]}>
        <Field label="Content" hint={TEMPLATE_HINT} error={error}>
          {(id, described) =>
            // The code box writes line breaks as LF: text holding a CR is edited in the YAML.
            !editor.readOnly && !fitsControl(textAt(file, ["content"]), true) ? (
              <AsYaml reason={SPANS_LINES} />
            ) : (
              <CodeArea
                id={id}
                describedBy={described}
                label={`Content of ${basename(target)}`}
                filename={basename(target)}
                templated
                className="h-56 resize-y"
                text={textAt(file, ["content"])}
                revision={editor.revision}
                readOnly={editor.readOnly}
                onChange={(text) =>
                  editor.change([...path, "content"], [set([...path, "content"], text)])
                }
              />
            )
          }
        </Field>
      </Slot>
      <CheckField path={[...path, "executable"]} label="Executable" />
      <Remove label="Remove this file" onRemove={onRemoved} />
    </Fields>
  );
}

// ---------------------------------------------------------------------------------------------
// Install steps

interface StepField {
  readonly key: string;
  readonly label: string;
  readonly placeholder?: string;
  readonly hint?: string;
  readonly optional?: boolean;
  readonly number?: boolean;
  readonly check?: boolean;
  /** Takes a whole row. */
  readonly wide?: boolean;
}

/** The fields of a download step, in order. */
const STEP_FIELDS: Readonly<Record<"github_release" | "steamcmd", ReadonlyArray<StepField>>> = {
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

export function StepFields({
  index,
  onRemoved,
}: {
  readonly index: number;
  readonly onRemoved: () => void;
}) {
  const editor = useEditor();
  const path = ["install", index];
  const step = getIn(editor.root, path);
  const kind = stepKindOf(step);
  const name = stepNameOf(step, index);
  const scriptPath = [...path, "shell", "script"];
  const scriptError = editor.problemAt(scriptPath);
  return (
    <Fields>
      <TextField optional path={[...path, "name"]} label="Name" placeholder={`Step ${index + 1}`} />
      {kind === "shell" ? (
        <>
          <ChoiceField
            path={[...path, "shell", "image"]}
            label="Runs in"
            hint={
              textAt(step, ["shell", "image"]) === "runtime"
                ? undefined
                : "alloco's installer has curl, jq, unzip and SteamCMD."
            }
            value={textAt(step, ["shell", "image"]) === "runtime" ? "runtime" : "installer"}
            options={[
              { value: "installer", label: "The installer" },
              { value: "runtime", label: "The server's own image" },
            ]}
            onChange={(next) =>
              editor.change(
                [...path, "shell", "image"],
                [set([...path, "shell", "image"], next === "runtime" ? "runtime" : undefined)],
              )
            }
          />
          <Slot path={scriptPath}>
            <Field
              label="Script"
              hint="Runs in the first volume with sh. Read recipe variables from the environment, e.g. $MC_VERSION."
              error={scriptError}
            >
              {(id, described) =>
                !editor.readOnly && !fitsControl(textAt(step, ["shell", "script"]), true) ? (
                  <AsYaml reason={SPANS_LINES} />
                ) : (
                  <CodeArea
                    id={id}
                    describedBy={described}
                    label={`Script of ${name}`}
                    filename="install.sh"
                    className="h-64 resize-y desk:h-96"
                    text={textAt(step, ["shell", "script"])}
                    revision={editor.revision}
                    readOnly={editor.readOnly}
                    onChange={(text) => editor.change(scriptPath, [set(scriptPath, text)])}
                  />
                )
              }
            </Field>
          </Slot>
        </>
      ) : null}
      {kind === "github_release" || kind === "steamcmd" ? (
        <div className={grid}>
          {STEP_FIELDS[kind].map((field) =>
            field.check === true ? (
              <div key={field.key} className="sm:col-span-2">
                <CheckField path={[...path, kind, field.key]} label={field.label} />
              </div>
            ) : (
              <TextField
                key={field.key}
                mono
                path={[...path, kind, field.key]}
                label={field.label}
                placeholder={field.placeholder}
                hint={field.hint}
                optional={field.optional ?? false}
                number={field.number ?? false}
                className={field.wide === true ? "sm:col-span-2" : undefined}
              />
            ),
          )}
        </div>
      ) : null}
      {kind === null ? (
        <AsYaml reason="The form does not know this kind of step. Change it in the YAML." />
      ) : null}
      <Remove label={`Remove ${name}`} onRemove={onRemoved} />
    </Fields>
  );
}
