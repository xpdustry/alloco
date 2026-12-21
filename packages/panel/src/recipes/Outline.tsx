/**
 * The recipe as an outline: it reads as a summary first, and each row opens one thing in a sheet
 * (a side panel on desktop, a bottom sheet on a phone). Edits apply as you type; Done closes.
 */
import { useDeferredValue, useLayoutEffect, useRef, useState, type ReactNode } from "react";

import { EXPOSURE_LABELS } from "../projects/portDraft.ts";
import { fieldsOf, recipeExposure } from "../projects/recipeFacts.ts";
import { Badge } from "../ui/Badge.tsx";
import { Button } from "../ui/Button.tsx";
import { cn } from "../ui/cn.ts";
import { Dialog } from "../ui/Dialog.tsx";
import { Group as Shared } from "../ui/Group.tsx";
import { Icon, type IconName } from "../ui/Icons.tsx";
import {
  fitsAt,
  getIn,
  isCovered,
  isObj,
  keptOf,
  keyOf,
  lineOf,
  listAt,
  mapAt,
  move,
  push,
  remove,
  set,
  textAt,
  type Json,
  type Op,
  type Path,
} from "./draft.ts";
import {
  AboutFields,
  AsYaml,
  ContainerFields,
  FileFields,
  PortFields,
  ReadyFields,
  RefusedEdit,
  ResourceFields,
  StepFields,
  VariableFields,
  VolumeFields,
} from "./fields.tsx";
import { EditorContext, fieldIdOf, useEditor, type RecipeEditor } from "./model.ts";
import {
  isGenerated,
  newVariableName,
  NEW_STEPS,
  STEP_KINDS,
  stepKindOf,
  variableNamesOf,
  variableTypeOf,
  type StepKind,
} from "./parts.ts";
import { isKnown } from "./schema.ts";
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
} from "./words.ts";

/**
 * What opening a sheet added: the text before and after, and the item as it was added. Closing it
 * untouched puts back the text from before.
 */
interface Added {
  readonly before: string;
  readonly after: string;
  /** A new variable's first name, or a new list item's value. */
  readonly item: Json;
}

type Sheet =
  | { readonly kind: "about" | "container" | "resources" | "ready" | "add-step" }
  | { readonly kind: "variable"; readonly name: string; readonly added?: Added }
  | {
      readonly kind: "port" | "volume" | "file" | "step";
      readonly index: number;
      readonly added?: Added;
    };

const LISTS = { port: "ports", volume: "volumes", file: "managedFiles", step: "install" } as const;

/** The part of the recipe a sheet edits, and the row that opens it. */
const pathOfSheet = (sheet: Sheet): Path => {
  switch (sheet.kind) {
    case "about":
      return ["name"];
    case "container":
      return ["runtime"];
    case "resources":
      return ["limits"];
    case "ready":
      return ["readiness"];
    case "add-step":
      return ["install"];
    case "variable":
      return ["variables", sheet.name];
    case "port":
    case "volume":
    case "file":
    case "step":
      return [LISTS[sheet.kind], sheet.index];
  }
};

const ABOUT = new Set(["slug", "name", "icon", "description", "notes", "kind"]);

/** Which sheet holds a field, so a problem can open it. Null: the form does not show it. */
export const sheetOf = (path: Path): Sheet | null => {
  const [head, second] = path;
  const index = typeof second === "number" ? second : null;
  if (head === "variables" && typeof second === "string") return { kind: "variable", name: second };
  if (index !== null) {
    if (head === "ports") return { kind: "port", index };
    if (head === "volumes") return { kind: "volume", index };
    if (head === "managedFiles") return { kind: "file", index };
    if (head === "install") return { kind: "step", index };
  }
  if (head === "readiness") return { kind: "ready" };
  if (head === "runtime") return { kind: "container" };
  if (head === "limits" || head === "architectures") return { kind: "resources" };
  if (ABOUT.has(String(head))) return { kind: "about" };
  return null;
};

const rowKey = (path: Path) => keyOf(path);

/** A sheet's part is a map, or not written yet: its fields can go there. */
const isFormed = (root: Json, path: Path) => {
  const value = getIn(root, path);
  return fitsAt(root, path) && (value === undefined || value === null || isObj(value));
};

/** The map a sheet's fields sit in: the whole recipe for About. */
const holderOf = (sheet: Sheet): Path => (sheet.kind === "about" ? [] : pathOfSheet(sheet));

const MISFIT =
  "The YAML holds something other than fields here, so the form cannot show them. Change it in the YAML.";

/** The item a sheet edits is still there, even after an edit in another tab. */
const isThere = (root: Json, sheet: Sheet) => {
  if (sheet.kind === "variable") return getIn(root, ["variables", sheet.name]) !== undefined;
  if ("index" in sheet) return getIn(root, [LISTS[sheet.kind], sheet.index]) !== undefined;
  return true;
};

const plural = (count: number, one: string) => `${count} ${one}${count === 1 ? "" : "s"}`;

function Row({
  label,
  value,
  detail,
  badges,
  path,
  rows,
  mono = false,
  onOpen,
}: {
  readonly label: ReactNode;
  readonly value: ReactNode;
  readonly detail?: ReactNode;
  readonly badges?: ReactNode;
  /** What the row stands for: problems under it show on it. */
  readonly path: Path;
  /** Other parts the row also opens. */
  readonly rows?: ReadonlyArray<Path>;
  readonly mono?: boolean;
  readonly onOpen: () => void;
}) {
  const editor = useEditor();
  const problems = [path, ...(rows ?? [])].flatMap((each) => editor.problemsUnder(each));
  const [first] = problems;
  return (
    <li>
      <button
        type="button"
        data-row={rowKey(path)}
        className={cn(
          "flex min-h-14 w-full items-center gap-3 px-4 py-2.5 text-left focus-ring-inset hover:bg-muted/40 active:bg-muted/60",
          first !== undefined && "bg-destructive/5",
        )}
        onClick={onOpen}
      >
        <span className="flex min-w-0 flex-1 flex-col gap-0.5 sm:flex-row sm:items-center sm:gap-4">
          <span
            className={cn(
              "shrink-0 text-sm sm:w-44 sm:truncate",
              mono ? "font-mono text-xs wrap-anywhere" : "text-muted-foreground",
            )}
          >
            {label}
          </span>
          <span className="flex min-w-0 flex-1 flex-col">
            <span className="truncate text-sm">{value}</span>
            {detail ? (
              <span className="truncate text-xs text-muted-foreground">{detail}</span>
            ) : null}
            {first === undefined ? null : (
              <span className="text-xs text-destructive-foreground">
                {first.message}
                {problems.length > 1 ? (
                  <span className="sr-only">
                    .{" "}
                    {problems
                      .slice(1)
                      .map((each) => each.message)
                      .join(". ")}
                  </span>
                ) : null}
              </span>
            )}
          </span>
        </span>
        <span className="flex shrink-0 items-center gap-1 max-sm:hidden">{badges}</span>
        {problems.length > 1 ? (
          <Badge size="sm" tone="danger" className="shrink-0" aria-hidden>
            {plural(problems.length, "problem")}
          </Badge>
        ) : null}
        <Icon name="chevronRight" className="size-4 shrink-0 text-muted-foreground" />
      </button>
    </li>
  );
}

function AddRow({
  icon = "plus",
  list,
  children,
  onClick,
}: {
  readonly icon?: IconName;
  /** The list it adds to: focus returns here when a new item is taken back out. */
  readonly list: string;
  readonly children: ReactNode;
  readonly onClick: () => void;
}) {
  return (
    <li>
      <button
        type="button"
        data-add={list}
        className="flex min-h-11 w-full items-center gap-2 px-4 text-left text-sm text-muted-foreground focus-ring-inset hover:bg-muted/40 hover:text-foreground"
        onClick={onClick}
      >
        <Icon name={icon} className="size-4" />
        {children}
      </button>
    </li>
  );
}

function Group({
  icon,
  title,
  count,
  lists = [],
  children,
}: {
  /** The first group's stand above the whole form, beside the way to its YAML. */
  readonly icon?: IconName;
  readonly title?: string;
  readonly count?: number;
  /** Lists the group shows: a problem with a whole list, such as a missing volume, shows here. */
  readonly lists?: ReadonlyArray<string>;
  readonly children: ReactNode;
}) {
  const editor = useEditor();
  const problems = lists.flatMap((list) =>
    editor.problemsUnder([list]).filter((problem) => problem.path.length === 1),
  );
  return (
    <Shared {...(icon && title ? { icon, title } : { label: "Recipe" })} count={count}>
      <ul className="flex flex-col divide-y">
        {problems.map((problem) => (
          <li
            key={keyOf(problem.path)}
            id={fieldIdOf(problem.path)}
            tabIndex={-1}
            className="bg-destructive/5 px-4 py-2.5 text-sm text-destructive-foreground focus-ring-inset"
          >
            {problem.message}
          </li>
        ))}
        {children}
      </ul>
    </Shared>
  );
}

function StepMoves({
  index,
  onMoved,
}: {
  readonly index: number;
  readonly onMoved: (to: number) => void;
}) {
  const editor = useEditor();
  const count = listAt(editor.root, ["install"]).length;
  const moveTo = (to: number) => {
    if (editor.change(["install"], [move(["install"], index, to)]) !== null) onMoved(to);
  };
  if (count <= 1) return null;
  return (
    <div className="flex items-center justify-between gap-2">
      <span className="text-xs text-muted-foreground">
        Step {index + 1} of {count}
      </span>
      {editor.readOnly ? null : (
        <span className="flex gap-1">
          <Button
            size="sm"
            variant="ghost"
            disabled={index === 0}
            onClick={() => moveTo(index - 1)}
          >
            <Icon name="arrowUp" />
            Earlier
          </Button>
          <Button
            size="sm"
            variant="ghost"
            disabled={index === count - 1}
            onClick={() => moveTo(index + 1)}
          >
            <Icon name="arrowDown" />
            Later
          </Button>
        </span>
      )}
    </div>
  );
}

/** Adds an item with one edit, for the sheet that opens on it; null when the form could not. */
const added = (editor: RecipeEditor, path: Path, op: Op, item: Json): Added | null => {
  const before = editor.draft.text;
  const next = editor.change(path, [op]);
  return next === null ? null : { before, after: next.text, item };
};

const addStep = (editor: RecipeEditor, kind: StepKind): Sheet | null => {
  const index = listAt(editor.root, ["install"]).length;
  const add = added(
    editor,
    ["install", index],
    push(["install"], NEW_STEPS[kind]),
    NEW_STEPS[kind],
  );
  return add === null ? null : { kind: "step", index, added: add };
};

function SheetBody({
  sheet,
  slugFixed,
  onClose,
  onOpen,
}: {
  readonly sheet: Sheet;
  readonly slugFixed: boolean;
  /** Closes the sheet from inside, its item removed or renamed. */
  readonly onClose: () => void;
  readonly onOpen: (sheet: Sheet) => void;
}) {
  const editor = useEditor();
  const removeItem = (path: Path) => {
    if (editor.change(path.slice(0, 1), [remove(path)]) !== null) onClose();
  };
  switch (sheet.kind) {
    case "about":
      return <AboutFields slugFixed={slugFixed} />;
    case "container":
      return <ContainerFields />;
    case "resources":
      return <ResourceFields />;
    case "ready":
      return <ReadyFields />;
    case "add-step":
      return (
        <div className="flex flex-col gap-3">
          <p className="text-sm text-muted-foreground">What should this step do?</p>
          <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap">
            {STEP_KINDS.map((kind) => (
              <Button
                key={kind}
                onClick={() => {
                  const step = addStep(editor, kind);
                  if (step !== null) onOpen(step);
                }}
              >
                <Icon name="plus" />
                {STEP_LABELS[kind]}
              </Button>
            ))}
          </div>
        </div>
      );
    case "variable":
      return (
        <VariableFields
          name={sheet.name}
          onRenamed={(name) => onOpen({ ...sheet, name })}
          onRemoved={() => removeItem(["variables", sheet.name])}
          onClose={onClose}
        />
      );
    case "port":
      return (
        <PortFields index={sheet.index} onRemoved={() => removeItem(["ports", sheet.index])} />
      );
    case "volume":
      return (
        <VolumeFields index={sheet.index} onRemoved={() => removeItem(["volumes", sheet.index])} />
      );
    case "file":
      return (
        <FileFields
          index={sheet.index}
          onRemoved={() => removeItem(["managedFiles", sheet.index])}
        />
      );
    case "step":
      return (
        <div className="flex flex-col gap-4">
          <StepMoves index={sheet.index} onMoved={(index) => onOpen({ kind: "step", index })} />
          <StepFields index={sheet.index} onRemoved={() => removeItem(["install", sheet.index])} />
        </div>
      );
  }
}

const sheetTitleOf = (root: Json, sheet: Sheet) => {
  switch (sheet.kind) {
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
      return `Variable ${sheet.name}`;
    case "port":
      return `Port ${textAt(root, ["ports", sheet.index, "name"])}`.trim();
    case "volume":
      return `Volume ${textAt(root, ["volumes", sheet.index, "name"])}`.trim();
    case "file":
      return textAt(root, ["managedFiles", sheet.index, "target"]) || "New file";
    case "step":
      return stepNameOf(getIn(root, ["install", sheet.index]), sheet.index);
  }
};

/**
 * An item a sheet added and left blank: untouched since, with a field still to fill in. A first
 * volume added as data at /data is complete as it is, and a variable someone named is theirs.
 */
const blankPathOf = (root: Json, sheet: Sheet): Path | null => {
  if (!("added" in sheet) || sheet.added === undefined) return null;
  if (sheet.kind === "variable")
    return sheet.added.item === sheet.name &&
      JSON.stringify(getIn(root, ["variables", sheet.name])) === "{}"
      ? ["variables", sheet.name]
      : null;
  if (!("index" in sheet)) return null;
  const path = [LISTS[sheet.kind], sheet.index];
  const item = JSON.stringify(sheet.added.item);
  return JSON.stringify(getIn(root, path)) === item && item.includes('""') ? path : null;
};

const NEW_PORT = (index: number): Json => ({
  name: index === 0 ? "game" : `port-${index + 1}`,
  containerPort: "",
});
const NEW_VOLUME = (index: number): Json =>
  index === 0 ? { name: "data", target: "/data" } : { name: `data-${index + 1}`, target: "" };
const NEW_FILE: Json = { target: "", content: "" };

interface Opens {
  readonly open: (sheet: Sheet) => void;
}

function RecipeGroup({ open }: Opens) {
  const { root } = useEditor();
  const cmd = listAt(root, ["runtime", "cmd"]);
  const archs = listAt(root, ["architectures"]).map(String);
  const description = textAt(root, ["description"]);
  const notes = textAt(root, ["notes"]).trim();
  return (
    <Group>
      <Row
        label="Name"
        path={["name"]}
        rows={[["slug"], ["icon"], ["kind"], ["description"]]}
        value={
          textAt(root, ["name"]) || <span className="text-muted-foreground">Not named yet</span>
        }
        detail={description === "" ? undefined : description}
        badges={
          <Badge size="sm" tone={kindOf(root) === "game" ? "game" : "service"}>
            {KIND_LABELS[kindOf(root)]}
          </Badge>
        }
        onOpen={() => open({ kind: "about" })}
      />
      {notes === "" ? null : (
        <Row
          label="Notes"
          path={["notes"]}
          value={<span className="whitespace-pre-line">{notes}</span>}
          onOpen={() => open({ kind: "about" })}
        />
      )}
      <Row
        label="Container"
        path={["runtime"]}
        value={
          <span className="font-mono text-xs">
            {textAt(root, ["runtime", "image"]) || "No image yet"}
          </span>
        }
        detail={
          cmd.length === 0 ? (
            "Runs the image's own command"
          ) : (
            <span className="font-mono">{lineOf(cmd)}</span>
          )
        }
        onOpen={() => open({ kind: "container" })}
      />
      <Row
        label="Resources"
        path={["limits"]}
        rows={[["architectures"]]}
        value={`${cpuText(getIn(root, ["limits", "cpuMillis"]))}, ${memoryText(getIn(root, ["limits", "memoryMiB"]))}`}
        detail={archs.length === 0 ? "Runs on any node" : `Only on ${archs.join(" and ")}`}
        onOpen={() => open({ kind: "resources" })}
      />
      <Row
        label="Ready when"
        path={["readiness"]}
        value={readinessSummaryOf(root)}
        onOpen={() => open({ kind: "ready" })}
      />
    </Group>
  );
}

function VariablesGroup({ open }: Opens) {
  const editor = useEditor();
  const { root, readOnly } = editor;
  const names = variableNamesOf(root);
  return (
    <Group icon="braces" title="Variables" count={names.length} lists={["variables"]}>
      {names.map((name) => {
        const variable = mapAt(root, ["variables", name]);
        const help = textAt(variable, ["description"]);
        return (
          <Row
            key={name}
            label={name}
            mono
            path={["variables", name]}
            value={help || variableSummaryOf(variable)}
            detail={help ? variableSummaryOf(variable) : undefined}
            badges={
              <>
                <Badge size="sm" tone="outline">
                  {TYPE_LABELS[variableTypeOf(variable)]}
                </Badge>
                {isGenerated(variable) ? (
                  <Badge size="sm" tone="info">
                    Generated
                  </Badge>
                ) : variable["secret"] === true ? (
                  <Badge size="sm" tone="neutral">
                    Secret
                  </Badge>
                ) : null}
                {variable["required"] === true ? (
                  <Badge size="sm" tone="warning">
                    Needed
                  </Badge>
                ) : null}
              </>
            }
            onOpen={() => open({ kind: "variable", name })}
          />
        );
      })}
      {names.length === 0 && readOnly ? (
        <li className="px-4 py-3 text-sm text-muted-foreground">No variables.</li>
      ) : null}
      {readOnly ? null : (
        <AddRow
          list="variables"
          onClick={() => {
            const name = newVariableName(root);
            const add = added(editor, ["variables", name], set(["variables", name], {}), name);
            if (add !== null) open({ kind: "variable", name, added: add });
          }}
        >
          {names.length === 0
            ? "Add a variable people set when they make a server"
            : "Add variable"}
        </AddRow>
      )}
    </Group>
  );
}

function StorageGroup({ open }: Opens) {
  const editor = useEditor();
  const { root, readOnly } = editor;
  const ports = listAt(root, ["ports"]);
  const volumes = listAt(root, ["volumes"]);
  const files = listAt(root, ["managedFiles"]);
  const add = (
    list: "ports" | "volumes" | "managedFiles",
    value: Json,
    kind: "port" | "volume" | "file",
  ) => {
    const index = listAt(root, [list]).length;
    const add = added(editor, [list, index], push([list], value), value);
    if (add !== null) open({ kind, index, added: add });
  };
  return (
    <Group icon="disk" title="Ports and storage" lists={["ports", "volumes", "managedFiles"]}>
      {ports.map((port, index) => {
        const exposure = recipeExposure(root, fieldsOf(port));
        return (
          <Row
            // oxlint-disable-next-line react/no-array-index-key -- a port's place in the list is its identity while its name is edited.
            key={`port-${index}`}
            label="Port"
            path={["ports", index]}
            value={
              <span className="font-mono text-xs">
                {textAt(port, ["name"]) || "unnamed"} {textAt(port, ["containerPort"]) || "…"}/
                {textAt(port, ["protocol"]) || "tcp"}
              </span>
            }
            badges={
              <Badge size="sm" tone={exposure === "http" ? "web" : "outline"}>
                {EXPOSURE_LABELS[exposure]}
              </Badge>
            }
            onOpen={() => open({ kind: "port", index })}
          />
        );
      })}
      {volumes.map((volume, index) => (
        <Row
          // oxlint-disable-next-line react/no-array-index-key -- a volume's place in the list is its identity while its name is edited.
          key={`volume-${index}`}
          label="Volume"
          path={["volumes", index]}
          value={
            <span className="font-mono text-xs">
              {textAt(volume, ["target"]) || "Not mounted yet"}
            </span>
          }
          detail={`${textAt(volume, ["name"])}${textAt(volume, ["sizeGiB"]) ? `, ${textAt(volume, ["sizeGiB"])} GiB offered` : ""}`}
          onOpen={() => open({ kind: "volume", index })}
        />
      ))}
      {files.map((file, index) => (
        <Row
          // oxlint-disable-next-line react/no-array-index-key -- a file's place in the list is its identity while its path is edited.
          key={`file-${index}`}
          label="File"
          path={["managedFiles", index]}
          value={
            <span className="font-mono text-xs">{textAt(file, ["target"]) || "New file"}</span>
          }
          detail="Overwritten before each start"
          onOpen={() => open({ kind: "file", index })}
        />
      ))}
      {readOnly ? (
        ports.length + volumes.length + files.length === 0 ? (
          <li className="px-4 py-3 text-sm text-muted-foreground">No ports, volumes or files.</li>
        ) : null
      ) : (
        <>
          <AddRow list="ports" onClick={() => add("ports", NEW_PORT(ports.length), "port")}>
            Add port
          </AddRow>
          <AddRow
            list="volumes"
            icon="disk"
            onClick={() => add("volumes", NEW_VOLUME(volumes.length), "volume")}
          >
            Add volume
          </AddRow>
          <AddRow
            list="managedFiles"
            icon="file"
            onClick={() => add("managedFiles", NEW_FILE, "file")}
          >
            Add a file written before each start
          </AddRow>
        </>
      )}
    </Group>
  );
}

function InstallGroup({ open }: Opens) {
  const { root, readOnly } = useEditor();
  const steps = listAt(root, ["install"]);
  return (
    <Group
      icon="download"
      title="Install"
      count={steps.length}
      lists={["install", "update", "reinstall"]}
    >
      {steps.map((step, index) => {
        const kind = stepKindOf(step);
        return (
          <Row
            // oxlint-disable-next-line react/no-array-index-key -- steps move and rename: their order is their identity.
            key={index}
            label={`${index + 1}. ${stepNameOf(step, index)}`}
            path={["install", index]}
            value={<span className="font-mono text-xs">{stepSummaryOf(step)}</span>}
            badges={
              <Badge size="sm" tone="outline">
                {kind === null ? "YAML" : STEP_LABELS[kind]}
              </Badge>
            }
            onOpen={() => open({ kind: "step", index })}
          />
        );
      })}
      {steps.length === 0 && readOnly ? (
        <li className="px-4 py-3 text-sm text-muted-foreground">No install steps.</li>
      ) : null}
      {readOnly ? null : (
        <AddRow list="install" onClick={() => open({ kind: "add-step" })}>
          {steps.length === 0 ? "Add a step that downloads the server" : "Add step"}
        </AddRow>
      )}
    </Group>
  );
}

function KeptGroup() {
  const editor = useEditor();
  const { root } = editor;
  const kept = keptOf(root);
  if (kept.length === 0) return null;
  return (
    <Group icon="code" title="Only in the YAML" count={kept.length}>
      {kept.map((path) => (
        <Row
          key={keyOf(path)}
          label={labelOf(root, path)}
          path={path}
          value={<span className="font-mono text-xs">{keyOf(path)}</span>}
          detail={
            isKnown(root, path)
              ? "The form keeps its value but does not show it. Open the YAML to change it."
              : "Not part of the recipe format."
          }
          onOpen={editor.openYaml}
        />
      ))}
    </Group>
  );
}

/**
 * The rows, from a snapshot of the editor that may lag a keystroke behind: typing in a sheet shows
 * at once, and the rows behind it catch up when the browser has a moment.
 */
function Groups({
  editor,
  open,
}: {
  readonly editor: RecipeEditor;
  readonly open: (sheet: Sheet) => void;
}) {
  return (
    <EditorContext value={editor}>
      <RecipeGroup open={open} />
      <VariablesGroup open={open} />
      <StorageGroup open={open} />
      <InstallGroup open={open} />
      <KeptGroup />
    </EditorContext>
  );
}

/** Where focus goes when a sheet closes: its row, or the row that adds another once it went. */
const returnFocus = (target: Sheet) => {
  const path = pathOfSheet(target);
  return (
    document.querySelector<HTMLElement>(`[data-row="${CSS.escape(rowKey(path))}"]`) ??
    document.querySelector<HTMLElement>(`[data-add="${CSS.escape(String(path[0]))}"]`)
  );
};

/** The open sheet: one a problem's Show names, closed once its item is gone. */
const useSheet = (editor: RecipeEditor) => {
  const { root } = editor;
  // A problem's "Show" opens the sheet holding its field, even when the form opens for it.
  const [sheet, setSheet] = useState<Sheet | null>(() =>
    editor.jump === null ? null : sheetOf(editor.jump.path),
  );
  const [jumped, setJumped] = useState(editor.jump);
  if (editor.jump !== jumped) {
    setJumped(editor.jump);
    const target = editor.jump === null ? null : sheetOf(editor.jump.path);
    if (target !== null) setSheet(target);
  }
  // The sheet last opened, after a rename or a move, and where focus goes once it closes.
  const last = useRef<Sheet | null>(null);
  const returning = useRef<Sheet | null>(null);
  // The item went, such as in another tab: its sheet goes too. A newer saved revision under an
  // unchanged draft can move a list's items, so a sheet on one by its place closes as well.
  const [base, setBase] = useState(editor.base);
  const moved = editor.base !== base && !editor.dirty && sheet !== null && "index" in sheet;
  if (editor.base !== base) setBase(editor.base);
  if (sheet !== null && (moved || !isThere(root, sheet))) setSheet(null);
  // oxlint-disable-next-line alloco/no-unreasoned-state-sync -- returns focus to the row a closed sheet stood for, once the rows show the edit it closed with.
  useLayoutEffect(() => {
    const target = returning.current;
    if (sheet !== null || target === null) return;
    returning.current = null;
    returnFocus(target)?.focus();
  }, [sheet]);
  const closeFrom = (from: Sheet | null) => {
    editor.landed();
    returning.current = from;
    setSheet(null);
  };
  return {
    sheet,
    open: (next: Sheet) => {
      last.current = next;
      setSheet(next);
    },
    /**
     * Done, Escape or outside: an item added and left blank goes back out. Untouched since, the
     * text is exactly as before Add; else the item goes, and what held it before stays.
     */
    close: () => {
      const blank = sheet === null ? null : blankPathOf(root, sheet);
      if (blank !== null && sheet !== null && "added" in sheet && sheet.added !== undefined) {
        if (editor.draft.text === sheet.added.after) editor.setText(sheet.added.before);
        else editor.change(blank.slice(0, 1), [remove(blank, true)]);
      }
      closeFrom(sheet);
    },
    /** Closed from inside: its item removed, or renamed on the way out. */
    closeInside: () => closeFrom(last.current ?? sheet),
  };
};

export function Outline({ slugFixed }: { readonly slugFixed: boolean }) {
  const editor = useEditor();
  const behind = useDeferredValue(editor);
  const { root } = editor;
  const { sheet, open, close, closeInside } = useSheet(editor);
  return (
    <div className="flex w-full flex-col gap-7 phone:gap-6">
      {/* Behind an open sheet, the rows may lag a keystroke; with none, they show the edit. */}
      <Groups editor={sheet === null ? editor : behind} open={open} />
      {sheet === null ? null : (
        <Dialog
          open
          side="right"
          title={sheetTitleOf(root, sheet)}
          // The outline returns focus itself, once the rows show what the sheet changed.
          finalFocus={() => false}
          onClose={close}
          footer={
            <Button variant="default" onClick={close}>
              Done
            </Button>
          }
        >
          <div className="flex flex-col gap-4">
            <RefusedEdit />
            {editor.readOnly || isFormed(root, holderOf(sheet)) ? (
              <SheetBody sheet={sheet} slugFixed={slugFixed} onClose={closeInside} onOpen={open} />
            ) : (
              <AsYaml reason={MISFIT} />
            )}
          </div>
          <OtherProblems path={pathOfSheet(sheet)} />
        </Dialog>
      )}
    </div>
  );
}

/** Problems the sheet has no field for, such as a key the format does not know. */
function OtherProblems({ path }: { readonly path: Path }) {
  const editor = useEditor();
  const others = editor.problemsUnder(path).filter((problem) => !isCovered(problem.path));
  if (others.length === 0) return null;
  return (
    <ul className="mt-4 flex flex-col gap-1 rounded-lg border border-destructive/30 px-3 py-2 text-xs">
      {others.map((problem) => (
        <li key={keyOf(problem.path)}>
          <span className="font-mono">{keyOf(problem.path)}</span>{" "}
          <span className="text-destructive-foreground">{problem.message}</span>
        </li>
      ))}
    </ul>
  );
}
