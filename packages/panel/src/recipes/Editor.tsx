/**
 * Everything around the outline: what the editor is doing, the raw YAML one click away, notices
 * about the draft, and the review before saving (changes in words, then the YAML diff).
 */
import { Component, useRef, useState, type ErrorInfo, type ReactNode } from "react";

import { Button } from "../ui/Button.tsx";
import { Callout } from "../ui/Callout.tsx";
import { Card } from "../ui/Card.tsx";
import { cn } from "../ui/cn.ts";
import { CodeArea, isSaveShortcut } from "../ui/CodeArea.tsx";
import { ConfirmDialog } from "../ui/ConfirmDialog.tsx";
import { Dialog } from "../ui/Dialog.tsx";
import { DialogCancel } from "../ui/DialogCancel.tsx";
import { Disclosure } from "../ui/Disclosure.tsx";
import { GroupHead, Words } from "../ui/Group.tsx";
import { Icon } from "../ui/Icons.tsx";
import { ProblemBanner } from "../ui/ProblemBanner.tsx";
import { countsOf, diffLines, finalNewlineChange } from "./diff.ts";
import { DiffLines } from "./DiffLines.tsx";
import {
  changesOf,
  isCovered,
  keyOf,
  listAt,
  mapAt,
  textAt,
  type Change,
  type Json,
  type Obj,
  type Path,
} from "./draft.ts";
import { MAX_YAML } from "./editor.ts";
import { RefusedEdit } from "./fields.tsx";
import { EditorContext, useEditor, type RecipeEditor } from "./model.ts";
import { Outline, sheetOf } from "./Outline.tsx";
import { KIND_LABELS, kindOf, labelOf, shortValue, unlistedOf } from "./words.ts";

const plural = (count: number, one: string, many = `${one}s`) =>
  `${count} ${count === 1 ? one : many}`;

/** Says where the editor stands: problems, the node's check, unsaved changes. */
function Status() {
  const editor = useEditor();
  const count = editor.shownCount;
  if (editor.readOnly) return "Read-only";
  return (
    <span role="status" className="flex min-w-0 flex-wrap items-center gap-x-2">
      {editor.dirty || editor.created ? (
        <span className="text-warning-foreground">
          {editor.created ? "Not saved yet" : "Unsaved changes"}
        </span>
      ) : (
        "Saved"
      )}
      {editor.check === "checking" ? <span>Checking…</span> : null}
      {editor.check === "failed" ? (
        <span>Could not check with the node. It checks again when you save.</span>
      ) : null}
      {count > 0 ? (
        <span className="text-destructive-foreground">{plural(count, "problem")}</span>
      ) : null}
    </span>
  );
}

/** A YAML file opened from disk, for a recipe that is not saved yet. */
function OpenFile({ onRead }: { readonly onRead: (text: string) => void }) {
  const input = useRef<HTMLInputElement>(null);
  const [error, setError] = useState<string | null>(null);
  const read = async (file: File) => {
    setError(null);
    if (file.size > MAX_YAML) {
      setError("Choose a YAML file of 256 KiB or less.");
      return;
    }
    try {
      onRead(await file.text());
    } catch {
      setError("Could not read this file.");
    }
  };
  return (
    <>
      <input
        aria-label="Recipe file"
        hidden
        type="file"
        accept=".yaml,.yml"
        ref={input}
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = "";
          if (file) void read(file);
        }}
      />
      <Button onClick={() => input.current?.click()}>
        <Icon name="upload" />
        <Words rest="file">Open</Words>
      </Button>
      {error === null ? null : (
        <span role="alert" className="text-xs text-destructive-foreground">
          {error}
        </span>
      )}
    </>
  );
}

/** The raw file, opened on purpose. It replaces the form until it parses again. */
/** Opens a file as the draft, and asks first when it would replace one. */
function OpenDraft() {
  const editor = useEditor();
  const [replacing, setReplacing] = useState<string | null>(null);
  return (
    <>
      <OpenFile
        onRead={(text) =>
          editor.draft.text.trim() === "" ? editor.setText(text) : setReplacing(text)
        }
      />
      {replacing === null ? null : (
        <ConfirmDialog
          title="Replace this draft?"
          pending={false}
          confirmLabel="Replace draft"
          cancelLabel="Keep editing"
          onClose={() => setReplacing(null)}
          onConfirm={() => {
            editor.setText(replacing);
            setReplacing(null);
          }}
        >
          Opening this file replaces the YAML you have here.
        </ConfirmDialog>
      )}
    </>
  );
}

function RawYaml({ label }: { readonly label: string }) {
  const editor = useEditor();
  const problem = editor.draft.parseProblem;
  return (
    <Card className="phone:grow">
      {editor.draft.yamlOnly === null || problem !== null ? null : (
        <p className="border-b px-4 py-2 text-xs text-muted-foreground">{editor.draft.yamlOnly}</p>
      )}
      {problem === null ? null : (
        <p
          id="recipe-yaml-problem"
          role="alert"
          className="border-b px-4 py-2 text-xs wrap-anywhere text-destructive-foreground"
        >
          {problem.line === null ? "" : `Line ${problem.line}: `}
          {problem.message} Fix it to go back to the form. Your text is kept as it is.
        </p>
      )}
      <CodeArea
        flush
        className="h-128 editor-plain phone:grow desk:h-160"
        label={label}
        describedBy={problem === null ? undefined : "recipe-yaml-problem"}
        filename="recipe.yaml"
        // The editor writes LF; the draft keeps a CRLF file's line endings.
        text={editor.draft.text.replaceAll("\r\n", "\n")}
        readOnly={editor.readOnly}
        onChange={editor.setText}
      />
    </Card>
  );
}

/** Problems with the whole file rather than one field. */
function DocumentProblems() {
  const { documentProblems, draft } = useEditor();
  if (documentProblems.length === 0 || draft.parseProblem !== null) return null;
  return (
    <Callout tone="danger" raised>
      <ul className="flex flex-col gap-1">
        {documentProblems.map((problem) => (
          <li key={problem.message}>{problem.message}</li>
        ))}
      </ul>
    </Callout>
  );
}

// ---------------------------------------------------------------------------------------------
// Review

const isLong = (value: Json | undefined) => typeof value === "string" && value.includes("\n");

function ChangeLine({ change, root }: { readonly change: Change; readonly root: Obj }) {
  const { before, after, path } = change;
  const label = labelOf(root, path);
  if (isLong(before) || isLong(after)) {
    const lines = diffLines(
      typeof before === "string" ? before : "",
      typeof after === "string" ? after : "",
    );
    const counts = countsOf(lines);
    return (
      <li className="flex flex-col gap-1.5 px-3 py-2 text-sm">
        <span className="font-medium">
          {label}{" "}
          <span className="font-normal text-muted-foreground">
            {before === undefined
              ? "added"
              : after === undefined
                ? "removed"
                : `${plural(counts.added, "line")} added, ${counts.removed} removed`}
          </span>
        </span>
        <DiffLines lines={lines} />
      </li>
    );
  }
  return (
    <li className="flex flex-col gap-0.5 px-3 py-2 text-sm sm:flex-row sm:items-baseline sm:gap-3">
      <span className="font-medium wrap-anywhere sm:w-56 sm:shrink-0">{label}</span>
      <span className="min-w-0 wrap-anywhere text-muted-foreground">
        {before === undefined ? (
          <>
            Added <span className="text-foreground">{shortValue(after, path)}</span>
          </>
        ) : after === undefined ? (
          <>
            Removed <span className="line-through">{shortValue(before, path)}</span>
          </>
        ) : (
          <>
            <span className="line-through">{shortValue(before, path)}</span> to{" "}
            <span className="text-foreground">{shortValue(after, path)}</span>
          </>
        )}
      </span>
    </li>
  );
}

/** A new recipe in a sentence: its name, kind and image, then how much it holds. */
const creationSummaryOf = (root: Obj) => {
  const name = textAt(root, ["name"]).trim() || "A recipe";
  const image = textAt(root, ["runtime", "image"]);
  return `${name}, a new ${KIND_LABELS[kindOf(root)].toLowerCase()} recipe${image === "" ? "" : ` running ${image}`}, with ${[
    plural(Object.keys(mapAt(root, ["variables"])).length, "variable"),
    plural(listAt(root, ["ports"]).length, "port"),
    plural(listAt(root, ["volumes"]).length, "volume"),
    plural(listAt(root, ["install"]).length, "install step"),
  ].join(", ")}.`;
};

/** A problem's Show has somewhere to go: a field in a sheet, or the YAML for what the form lacks. */
const showable = (path: Path) => path.length === 0 || !isCovered(path) || sheetOf(path) !== null;

const SHOWN_CHANGES = 60;

/** What holds saving back, each with a way to its field where there is one. */
function ProblemList({ onShow }: { readonly onShow: () => void }) {
  const editor = useEditor();
  const { problems, root } = editor;
  // The node lists 100 at most, the last one saying how many more it found.
  const unlisted = problems.reduce((sum, problem) => sum + unlistedOf(problem), 0);
  const total = problems.length + unlisted - (unlisted > 0 ? 1 : 0);
  const nameOf = (path: Path) => (path.length === 0 ? "The file" : labelOf(root, path));
  return (
    <div className="flex flex-col gap-3">
      <p className="text-sm">
        Fix {total === 1 ? "this problem" : `these ${total} problems`} before saving.
      </p>
      <ul className="flex flex-col divide-y rounded-lg border">
        {problems.map((problem) => (
          <li
            key={`${keyOf(problem.path)}:${problem.message}`}
            className="flex items-center gap-3 px-3 py-2 text-sm"
          >
            <span className="min-w-0 flex-1">
              <span className="text-xs text-muted-foreground">{nameOf(problem.path)}</span>
              <span className="block text-destructive-foreground">{problem.message}</span>
            </span>
            {unlistedOf(problem) > 0 || !showable(problem.path) ? null : (
              <Button
                size="sm"
                variant="ghost"
                aria-label={`Show ${nameOf(problem.path).replace(/^The file$/u, "the file")}`}
                onClick={() => {
                  onShow();
                  editor.goTo(problem.path);
                }}
              >
                Show
              </Button>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

/** What a save changes, in words: a new recipe in a sentence, else each change. */
function ChangeWords({
  changes,
  newline,
}: {
  readonly changes: ReadonlyArray<Change>;
  readonly newline: ReturnType<typeof finalNewlineChange>;
}) {
  const { created, root } = useEditor();
  if (created) return <p className="text-sm">{creationSummaryOf(root)}</p>;
  if (changes.length === 0)
    return (
      <p className="text-sm text-muted-foreground">
        {newline === "added"
          ? "Only a final line break is added."
          : newline === "removed"
            ? "Only the final line break is removed."
            : "Only comments or formatting changed."}
      </p>
    );
  return (
    <ul aria-label="Changes" className="flex flex-col divide-y rounded-lg border">
      {changes.slice(0, SHOWN_CHANGES).map((change) => (
        <ChangeLine key={keyOf(change.path)} change={change} root={root} />
      ))}
      {changes.length > SHOWN_CHANGES ? (
        <li className="px-3 py-2 text-sm text-muted-foreground">
          And {plural(changes.length - SHOWN_CHANGES, "more change")}. The YAML below has them all.
        </li>
      ) : null}
    </ul>
  );
}

/** The YAML diff, worked out when it is shown. */
function YamlDiff({ base, text }: { readonly base: string; readonly text: string }) {
  return <DiffLines lines={diffLines(base, text)} />;
}

function ReviewBody({ onShow }: { readonly onShow: () => void }) {
  const editor = useEditor();
  const { problems, draft, root, base, created } = editor;
  if (problems.length > 0) return <ProblemList onShow={onShow} />;
  // A new recipe's YAML is all added: no counts to say, and no diff until it is unfolded.
  const lines = created ? null : diffLines(base, draft.text);
  const counts = lines === null ? null : countsOf(lines);
  const changes = created ? [] : changesOf(editor.savedRoot, root);
  const newline = created ? null : finalNewlineChange(base, draft.text);
  return (
    <div className="flex flex-col gap-3">
      {editor.check === "failed" ? (
        <p className="text-xs text-muted-foreground">
          Could not check with the node. It checks again when you save.
        </p>
      ) : null}
      <ChangeWords changes={changes} newline={newline} />
      <Disclosure.Root defaultOpen={!created && changes.length === 0} className="flex flex-col">
        <Disclosure.Trigger className="touch-target flex min-h-9 items-center gap-1.5 self-start rounded-sm text-xs text-muted-foreground focus-ring hover:text-foreground pointer-coarse:min-h-11">
          <Icon
            name="chevronRight"
            className="size-3.5 duration-200 ease-panel in-data-[panel-open]:rotate-90 motion-safe:transition-transform"
          />
          {counts === null
            ? "The YAML"
            : `The YAML: ${counts.added} added, ${counts.removed} removed`}
        </Disclosure.Trigger>
        <Disclosure.Panel>
          <div className="pt-2">
            {lines === null ? (
              <YamlDiff base={base} text={draft.text} />
            ) : (
              <DiffLines lines={lines} />
            )}
          </div>
        </Disclosure.Panel>
      </Disclosure.Root>
    </div>
  );
}

export interface Saving {
  readonly label: string;
  readonly pending: boolean;
  readonly error: unknown;
  /** Why saving is not possible right now, such as someone else saving first. */
  readonly blocked: string | null;
  readonly description?: ReactNode;
  /** What a draft from a server copied as written: named again before it is saved. */
  readonly copied?: ReadonlyArray<string> | undefined;
  /** What else saving sends, such as a copy's share groups. */
  readonly note?: ReactNode;
  /** Saves, then calls `done` once the node took it. */
  readonly save: (done: () => void) => void;
}

function ReviewDialog({
  saving,
  onClose,
}: {
  readonly saving: Saving;
  readonly onClose: () => void;
}) {
  const editor = useEditor();
  const fixing = editor.problems.length > 0;
  // Only validation errors for the current YAML block saving. If the check failed or is
  // still pending, the node validates the document again on save.
  const checking = editor.check === "checking";
  // Keep the reviewed draft unchanged during creation.
  const sending = saving.pending;
  // Show moves focus to the invalid field when the review closes.
  const showing = useRef(false);
  return (
    <Dialog
      open
      side="wide"
      dismissible={!sending}
      finalFocus={() => !showing.current}
      title={fixing ? "Not ready to save" : editor.created ? "Review the recipe" : "Review changes"}
      description={fixing ? undefined : saving.description}
      onClose={onClose}
      footer={
        <>
          <DialogCancel disabled={sending} onClick={onClose}>
            Keep editing
          </DialogCancel>
          <Button
            variant="default"
            disabled={fixing || saving.blocked !== null}
            loading={saving.pending}
            onClick={() => saving.save(onClose)}
          >
            {saving.label}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3">
        <ProblemBanner error={saving.error} />
        {saving.blocked === null ? null : (
          <Callout inline tone="warning">
            {saving.blocked}
          </Callout>
        )}
        {checking ? (
          <p role="status" className="text-xs text-muted-foreground">
            Checking with the node…
          </p>
        ) : null}
        {saving.copied === undefined || saving.copied.length === 0 ? null : (
          <Copied copied={saving.copied} />
        )}
        {saving.note ?? null}
        <ReviewBody
          onShow={() => {
            showing.current = true;
            onClose();
          }}
        />
      </div>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------------------------
// The editor

function Actions({
  onReview,
  onDiscard,
}: {
  readonly onReview: () => void;
  readonly onDiscard: (() => void) | null;
}) {
  const editor = useEditor();
  const [discarding, setDiscarding] = useState(false);
  const toggle =
    editor.mode === "form" ? (
      <Button onClick={editor.openYaml}>
        <Icon name="code" />
        <span className="@max-sm/group:sr-only">YAML</span>
      </Button>
    ) : (
      <Button
        disabled={!editor.formable}
        title={
          editor.draft.parseProblem !== null
            ? "Fix the YAML first."
            : (editor.draft.yamlOnly ?? undefined)
        }
        onClick={editor.openForm}
      >
        <Icon name="sliders" />
        <span className="@max-sm/group:sr-only">Form</span>
      </Button>
    );
  if (editor.readOnly) return toggle;
  return (
    <>
      {toggle}
      {editor.dirty && onDiscard !== null ? (
        <Button variant="ghost" onClick={() => setDiscarding(true)}>
          <Icon name="undo" />
          <span className="@max-sm/group:sr-only">Discard</span>
        </Button>
      ) : null}
      {editor.dirty || editor.created ? (
        <Button
          variant="default"
          onClick={() => {
            editor.revealAll();
            onReview();
          }}
        >
          <Words rest={editor.created ? "and create" : "and save"}>Review</Words>
        </Button>
      ) : null}
      {discarding && onDiscard !== null ? (
        <ConfirmDialog
          title="Discard unsaved changes?"
          confirmLabel="Discard changes"
          cancelLabel="Keep editing"
          pending={false}
          onClose={() => setDiscarding(false)}
          onConfirm={() => {
            onDiscard();
            setDiscarding(false);
          }}
        >
          Your changes to this recipe have not been saved.
        </ConfirmDialog>
      ) : null}
    </>
  );
}

const FORM_HEAD = { icon: "book", title: "Recipe" } as const;
const YAML_HEAD = { icon: "code", title: "YAML" } as const;

export function RecipeEditorView({
  editor,
  label,
  saving,
  notices,
  onDiscard,
}: {
  readonly editor: RecipeEditor;
  /** The accessible name of the YAML editor. */
  readonly label: string;
  readonly saving: Saving;
  readonly notices?: ReactNode;
  readonly onDiscard: (() => void) | null;
}) {
  const [reviewing, setReviewing] = useState(false);
  const yaml = editor.mode === "yaml";
  return (
    <EditorContext value={editor}>
      <div
        data-dockless={editor.mode === "yaml" || editor.created ? "" : undefined}
        className={cn(
          "flex min-w-0 flex-col gap-4 phone:grow desk:gap-7",
          editor.created && editor.mode === "form" && "phone:pb-safe-2",
        )}
        onKeyDown={(event) => {
          if (!isSaveShortcut(event) || editor.readOnly) return;
          event.preventDefault();
          editor.revealAll();
          if (editor.dirty || editor.created) setReviewing(true);
        }}
      >
        {notices === undefined ? null : <div className="flex flex-col gap-3">{notices}</div>}
        <DocumentProblems />
        {yaml ? null : <RefusedEdit />}
        <section
          aria-label={yaml ? "YAML" : "Recipe"}
          className="@container/group flex min-w-0 flex-col gap-3 phone:grow"
        >
          <GroupHead
            {...(yaml ? YAML_HEAD : FORM_HEAD)}
            description={
              <>
                <Status />
                {yaml && !editor.readOnly ? (
                  <p>Form edits rewrite the YAML. Only the comment at the top is kept.</p>
                ) : null}
              </>
            }
            actions={
              <>
                {yaml && editor.created && !editor.readOnly ? <OpenDraft /> : null}
                <Actions onReview={() => setReviewing(true)} onDiscard={onDiscard} />
              </>
            }
          />
          {yaml ? (
            <RawYaml label={label} />
          ) : (
            <FormBoundary onFail={editor.openYaml}>
              <Outline slugFixed={!editor.created} />
            </FormBoundary>
          )}
        </section>
        {reviewing ? <ReviewDialog saving={saving} onClose={() => setReviewing(false)} /> : null}
      </div>
    </EditorContext>
  );
}

/**
 * Should the form ever fail to show a text, the text is still the draft: the YAML opens with it,
 * as it is, and nothing is lost.
 */
class FormBoundary extends Component<
  { readonly onFail: () => void; readonly children: ReactNode },
  { readonly failed: boolean }
> {
  override state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  override componentDidCatch(_error: unknown, _info: ErrorInfo) {
    this.props.onFail();
  }

  override render() {
    return this.state.failed ? null : this.props.children;
  }
}

function Copied({ copied }: { readonly copied: ReadonlyArray<string> }) {
  return (
    <Callout tone="warning" title="Check for secrets before sharing">
      <p>
        These fields were copied directly. Remove passwords and other secrets, including those in
        URLs.
      </p>
      <ul aria-label="Copied as written" className="list-inside list-disc text-xs wrap-anywhere">
        {copied.map((item) => (
          <li key={item}>{item}</li>
        ))}
      </ul>
    </Callout>
  );
}

/** A draft saved from a server lists what did not come with it, and what came as written. */
export function DraftNotice({
  leftOut,
  copied,
}: {
  readonly leftOut: ReadonlyArray<string>;
  readonly copied: ReadonlyArray<string>;
}) {
  return (
    <>
      <Callout tone="info">
        <p>Anyone who can use the recipe can read its YAML.</p>
        {leftOut.length === 0 ? null : (
          <Disclosure.Root className="flex flex-col">
            <Disclosure.Trigger className="flex min-h-9 items-center gap-1.5 self-start rounded-sm text-left focus-ring pointer-coarse:min-h-11">
              <Icon
                name="chevronRight"
                className="size-4 shrink-0 duration-200 ease-panel in-data-[panel-open]:rotate-90 motion-safe:transition-transform"
              />
              {plural(leftOut.length, "item", "items")} left out
            </Disclosure.Trigger>
            <Disclosure.Panel>
              <ul className="list-inside list-disc pt-1 text-xs wrap-anywhere text-muted-foreground">
                {leftOut.map((item) => (
                  <li key={item}>{item}</li>
                ))}
              </ul>
            </Disclosure.Panel>
          </Disclosure.Root>
        )}
      </Callout>
      {copied.length === 0 ? null : <Copied copied={copied} />}
    </>
  );
}
