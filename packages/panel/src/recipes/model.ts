/**
 * The recipe editor's state: one text, the form or raw YAML showing it, and its problems. The node
 * checks the text a moment after typing pauses; only its answer for the text as it is now can hold
 * back saving. A check that fails or runs late never does: the node checks again when it saves.
 */
import { createContext, use, useEffect, useLayoutEffect, useRef, useState } from "react";

import { checkRecipe } from "../api/orgAdmin.ts";
import {
  draftOf,
  edited,
  holds,
  isCovered,
  isRefusal,
  keyOf,
  usesCrlf,
  type Draft,
  type Op,
  type Path,
} from "./draft.ts";
import { MAX_YAML } from "./editor.ts";
import { hintAt, type Problem } from "./schema.ts";
import { plainProblem } from "./words.ts";

export type { Problem } from "./schema.ts";

const WAIT_MS = 400;
/** A check slower than this counts as failed: saving never waits on it. */
const DEADLINE_MS = 10_000;

interface Answer {
  readonly text: string;
  readonly problems: ReadonlyArray<Problem>;
}

type CheckState = "idle" | "checking" | "checked" | "failed";

export interface Seed {
  readonly text: string;
  readonly problems: ReadonlyArray<Problem>;
}

const answerOf = (text: string, problems: ReadonlyArray<Problem>): Answer => ({
  text,
  problems: problems.map((problem) => ({
    path: problem.path,
    message: plainProblem(problem.message),
  })),
});

/**
 * Asks the node about `text` once typing pauses. A newer text aborts the request for an older one,
 * so one is in flight at most and only the answer for the text as it is now is kept.
 */
const useNodeCheck = (text: string, enabled: boolean, seed: Seed | undefined) => {
  const [answer, setAnswer] = useState<Answer | null>(() =>
    seed === undefined ? null : answerOf(seed.text, seed.problems),
  );
  const [failed, setFailed] = useState<string | null>(null);
  // oxlint-disable-next-line alloco/no-unreasoned-state-sync -- sends the text to the node once typing pauses, aborting the request for older text.
  useEffect(() => {
    if (!enabled || answer?.text === text || failed === text) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(DEADLINE_MS)]);
      checkRecipe(text, signal).then(
        (data) => {
          if (!controller.signal.aborted) setAnswer(answerOf(text, data.problems));
        },
        () => {
          if (!controller.signal.aborted) setFailed(text);
        },
      );
    }, WAIT_MS);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [text, enabled, answer, failed]);
  const state: CheckState = !enabled
    ? "idle"
    : answer?.text === text
      ? "checked"
      : failed === text
        ? "failed"
        : "checking";
  return {
    state,
    /** The node's problems with the text as it is now, once it answered. */
    current: answer?.text === text ? answer.problems : null,
    /** While a newer text is being checked, the last answer still shows, holding nothing back. */
    shown: answer?.text === text || state === "checking" ? (answer?.problems ?? []) : [],
  };
};

export interface EditorOptions {
  /** The saved text: empty for a recipe that is not saved yet. */
  readonly base: string;
  readonly draft: Draft;
  readonly onDraft: (next: Draft) => void;
  readonly readOnly: boolean;
  /** Ask the node too. Only someone who may save a recipe may ask. */
  readonly nodeChecks: boolean;
  /** The node's problems with the text the editor opened with, when it already has them. */
  readonly seed?: Seed | undefined;
  /**
   * Problems only the page knows, such as an ID that must not change. Where the node names a
   * problem with the same field, the node's shows instead.
   */
  readonly extra?: ReadonlyArray<Problem>;
}

const NONE: ReadonlyArray<Problem> = [];

const documentProblemsOf = (draft: Draft): ReadonlyArray<Problem> => {
  if (draft.parseProblem !== null) return [{ path: [], message: draft.parseProblem.message }];
  if (draft.text.trim() === "") return [{ path: [], message: "Write the recipe, or open a file." }];
  if (new TextEncoder().encode(draft.text).length > MAX_YAML)
    return [{ path: [], message: "Keep the recipe to 256 KiB." }];
  return [];
};

const byPath = (problems: ReadonlyArray<Problem>) => {
  const seen = new Set<string>();
  return problems.filter((problem) => {
    const key = `${keyOf(problem.path)}:${problem.message}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
};

export const useRecipeEditor = ({
  base,
  draft,
  onDraft,
  readOnly,
  nodeChecks,
  seed,
  extra = NONE,
}: EditorOptions) => {
  const created = base === "";
  const formable = draft.parseProblem === null && draft.yamlOnly === null;
  // An existing recipe shows every problem; a new one shows a field's once it is edited.
  // A draft the node already checked, such as one saved from a server, shows its problems at once.
  const [touched, setTouched] = useState<ReadonlyArray<Path> | "all">(() =>
    created && seed === undefined ? [] : "all",
  );
  const [mode, setMode] = useState<"form" | "yaml">(() => (formable ? "form" : "yaml"));
  const [jump, setJump] = useState<{ readonly path: Path; readonly at: number } | null>(null);
  // A form edit not made, and the text it was made on: it shows until the text changes.
  const [refused, setRefused] = useState<{ readonly text: string; readonly why: string } | null>(
    null,
  );
  // Incremented on refusal so code boxes restore the last accepted text.
  const [revision, setRevision] = useState(0);
  // Two edits in one event, such as a rename and closing its sheet, each build on the last.
  const latest = useRef(draft);
  // oxlint-disable-next-line alloco/no-unreasoned-state-sync -- edits build on the draft the page last rendered.
  useLayoutEffect(() => {
    latest.current = draft;
  }, [draft]);
  const { root } = draft;
  const dirty = draft.text !== base;
  const documentProblems = documentProblemsOf(draft);
  // The node is asked only about text it could save: someone who may only read never asks.
  const askable = nodeChecks && !readOnly && (dirty || created) && documentProblems.length === 0;
  const check = useNodeCheck(draft.text, askable, seed);
  // A page's problem gives way to the node's with the same field: only one shows there.
  const pageOnly = (node: ReadonlyArray<Problem>) =>
    extra.filter((problem) => !node.some((each) => keyOf(each.path) === keyOf(problem.path)));
  const current = check.current ?? [];
  const blocking = byPath([...documentProblems, ...pageOnly(current), ...current]);
  const isShown = (path: Path) =>
    touched === "all" || touched.some((each) => holds(each, path) || holds(path, each));
  const visible = byPath([...documentProblems, ...pageOnly(check.shown), ...check.shown]).filter(
    (problem) => isShown(problem.path),
  );
  const mustYaml = (path: Path) => path.length === 0 || !isCovered(path) || !formable;
  return {
    base,
    created,
    readOnly,
    draft,
    root,
    /** The saved recipe's value, for the review: parsed once, and not at all while unchanged. */
    savedRoot: created ? {} : dirty ? draftOf(base).root : root,
    dirty,
    mode: formable ? mode : "yaml",
    formable,
    check: check.state,
    /** What holds back saving: the file's own problems, the page's, and the node's for this text. */
    problems: blocking,
    /** Problems shown so far: a new recipe shows a field's once it is edited. */
    shownCount: visible.length,
    /** Problems for the whole document rather than one field. */
    documentProblems: visible.filter((problem) => problem.path.length === 0),
    /** Why the last form edit was not made, while the text is as it was then. */
    refused: refused !== null && refused.text === draft.text ? refused.why : null,
    /** Increments when a form edit is refused, so controlled code boxes put back the last text. */
    revision,
    jump,
    openYaml: () => setMode("yaml"),
    openForm: () => {
      if (formable) setMode("form");
    },
    /**
     * Applies a form edit, writing the YAML again; the path counts as touched. Gives the new
     * draft, the same one when the edit changed nothing, or null when the form could not write
     * it: the draft stays and `refused` says why.
     */
    change: (path: Path, ops: ReadonlyArray<Op>): Draft | null => {
      if (readOnly) return latest.current;
      const next = edited(latest.current, ops);
      setTouched((now) => (now === "all" ? now : [...now, path]));
      if (isRefusal(next)) {
        setRefused({ text: latest.current.text, why: next.refused });
        setRevision((count) => count + 1);
        return null;
      }
      if (next === latest.current) return next;
      setRefused(null);
      latest.current = next;
      onDraft(next);
      return next;
    },
    setText: (typed: string) => {
      if (readOnly) return;
      // The YAML editor writes LF: a file written with CRLF keeps them.
      const text =
        usesCrlf(latest.current.text) && !typed.includes("\r")
          ? typed.replaceAll("\n", "\r\n")
          : typed;
      const next = draftOf(text);
      setRefused(null);
      latest.current = next;
      onDraft(next);
    },
    /** The node's word on a field, else a hint about what the field holds. */
    problemAt: (path: Path) => {
      if (!isShown(path)) return null;
      const found = visible.find((problem) => keyOf(problem.path) === keyOf(path));
      return found?.message ?? (readOnly ? null : hintAt(root, path));
    },
    /** Shown problems under a path, such as one variable or a whole section. */
    problemsUnder: (path: Path) => visible.filter((problem) => holds(path, problem.path)),
    revealAll: () => setTouched("all"),
    /** Show a problem's field: the form opens the sheet that holds it and focuses the field. */
    goTo: (path: Path) => {
      setTouched("all");
      if (mustYaml(path)) {
        setMode("yaml");
        return;
      }
      setMode("form");
      setJump({ path, at: Date.now() });
    },
    /** A sheet has closed: the Show that opened it is done. */
    landed: () => setJump(null),
  };
};

export type RecipeEditor = ReturnType<typeof useRecipeEditor>;

export const EditorContext = createContext<RecipeEditor | null>(null);

export const useEditor = () => {
  const editor = use(EditorContext);
  if (editor === null) throw new Error("useEditor needs an EditorContext.");
  return editor;
};

/** Where a field sits in the page, so a problem can bring it into view. */
export const fieldIdOf = (path: Path) =>
  `recipe-field-${keyOf(path).replace(/[^A-Za-z0-9_-]/gu, "_")}`;
