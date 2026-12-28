import type { Html } from "effect/ui/html";

import { Button, PlainButton } from "../ui/Button.ts";
import { Callout, InlineCallout, ProblemBanner } from "../ui/Callout.ts";
import { cn } from "../ui/cn.ts";
import { Dialog, DialogCancel } from "../ui/Dialog.ts";
import { Fold } from "../ui/Fold.ts";
import { plural } from "../ui/format.ts";
import { Icon } from "../ui/Icons.ts";
import type { Problem } from "../ui/problem.ts";
import { countChanges, diffLines, finalNewlineChange } from "../ui/textLineDiff.ts";
import { RecipeDiffLines } from "./RecipeDiffView.ts";
import { isShowable, RecipeEditorMessage as Message } from "./recipeEditorModel.ts";
import { KIND_LABELS, kindOf, labelOf, shortValue, unlistedOf } from "./recipeLabels.ts";
import type { RecipeProblemAt } from "./recipeSchema.ts";
import {
  type Change,
  changesOf,
  draftOf,
  type Json,
  keyOf,
  listAt,
  mapAt,
  type Obj,
  type Path,
  textAt,
} from "./recipeText.ts";

type H = Html.H<Message>;

const SHOWN_CHANGES = 60;

const LINK =
  "touch-target flex min-h-9 items-center gap-1.5 self-start rounded-sm text-xs text-muted-foreground focus-ring hover:text-foreground pointer-coarse:min-h-11";

const FoldLink = (h: H, open: boolean, label: string) => [
  Icon(
    h,
    "chevronRight",
    cn(
      "size-3.5 shrink-0 duration-200 ease-panel motion-safe:transition-transform",
      open && "rotate-90",
    ),
  ),
  label,
];

const isLong = (value: Json | undefined) => typeof value === "string" && value.includes("\n");
const textOf = (value: Json | undefined) => (typeof value === "string" ? value : "");

const ChangeLine = (h: H, root: Obj, { before, after, path }: Change) => {
  const label = labelOf(root, path);
  if (isLong(before) || isLong(after)) {
    const lines = diffLines(textOf(before), textOf(after));
    const { added, removed } = countChanges(lines);
    return h.li
      .key(keyOf(path))
      .class("flex flex-col gap-1.5 px-3 py-2 text-sm")
      .children(
        h.span
          .class("font-medium")
          .children(
            `${label} `,
            h.span
              .class("font-normal text-muted-foreground")
              .children(
                before === undefined
                  ? "added"
                  : after === undefined
                    ? "removed"
                    : `${plural(added, "line")} added, ${removed} removed`,
              ),
          ),
        RecipeDiffLines(h, lines),
      );
  }
  const now = h.span.class("text-foreground").children(shortValue(after, path));
  const was = h.span.class("line-through").children(shortValue(before, path));
  return h.li
    .key(keyOf(path))
    .class("flex flex-col gap-0.5 px-3 py-2 text-sm sm:flex-row sm:items-baseline sm:gap-3")
    .children(
      h.span.class("font-medium wrap-anywhere sm:w-56 sm:shrink-0").children(label),
      " ",
      before === undefined
        ? h.span.class("min-w-0 wrap-anywhere text-muted-foreground").children("Added ", now)
        : after === undefined
          ? h.span.class("min-w-0 wrap-anywhere text-muted-foreground").children("Removed ", was)
          : h.span.class("min-w-0 wrap-anywhere text-muted-foreground").children(was, " to ", now),
    );
};

const creationSummaryOf = (root: Obj) => {
  const name = textAt(root, ["name"]).trim() || "A recipe";
  const image = textAt(root, ["runtime", "image"]);
  const counts = [
    plural(Object.keys(mapAt(root, ["variables"])).length, "variable"),
    plural(listAt(root, ["ports"]).length, "port"),
    plural(listAt(root, ["volumes"]).length, "volume"),
    plural(listAt(root, ["install"]).length, "install step"),
  ];
  return `${name}, a new ${KIND_LABELS[kindOf(root)].toLowerCase()} recipe${image === "" ? "" : ` running ${image}`}, with ${counts.join(", ")}.`;
};

const NEWLINES = {
  added: "Only a final line break is added.",
  removed: "Only the final line break is removed.",
} as const;

const ChangeWords = (
  h: H,
  root: Obj,
  changes: ReadonlyArray<Change>,
  base: string,
  text: string,
) => {
  if (changes.length === 0) {
    const newline = finalNewlineChange(base, text);
    return h.p
      .key("words")
      .class("text-sm text-muted-foreground")
      .children(newline === null ? "Only comments or formatting changed." : NEWLINES[newline]);
  }
  const more = changes.length - SHOWN_CHANGES;
  return h.ul
    .key("changes")
    .attr("aria-label", "Changes")
    .class("flex flex-col divide-y rounded-lg border")
    .children(
      changes.slice(0, SHOWN_CHANGES).map((change) => ChangeLine(h, root, change)),
      more > 0
        ? h.li
            .key("more")
            .class("px-3 py-2 text-sm text-muted-foreground")
            .children(`And ${plural(more, "more change")}. The YAML below has them all.`)
        : null,
    );
};

/** The node lists 100 problems at most, the last one saying how many more it found. */
const ProblemList = (h: H, root: Obj, problems: ReadonlyArray<RecipeProblemAt>) => {
  const unlisted = problems.reduce((sum, problem) => sum + unlistedOf(problem), 0);
  const total = problems.length + unlisted - (unlisted > 0 ? 1 : 0);
  const nameOf = (path: Path) => (path.length === 0 ? "The file" : labelOf(root, path));
  return h.div
    .key("problems")
    .class("flex flex-col gap-3")
    .children(
      h.p
        .class("text-sm")
        .children(`Fix ${total === 1 ? "this problem" : `these ${total} problems`} before saving.`),
      h.ul.class("flex flex-col divide-y rounded-lg border").children(
        problems.map((problem) =>
          h.li
            .key(`${keyOf(problem.path)}:${problem.message}`)
            .class("flex items-center gap-3 px-3 py-2 text-sm")
            .children(
              h.span
                .class("min-w-0 flex-1")
                .children(
                  h.span.class("text-xs text-muted-foreground").children(nameOf(problem.path)),
                  h.span.class("block text-destructive-foreground").children(problem.message),
                ),
              unlistedOf(problem) > 0 || !isShowable(problem.path)
                ? null
                : Button(h, {
                    size: "sm",
                    variant: "ghost",
                    label: `Show ${problem.path.length === 0 ? "the file" : nameOf(problem.path)}`,
                    onPress: Message.ClickedShow({ path: problem.path }),
                    children: ["Show"],
                  }),
            ),
        ),
      ),
    );
};

export const CopiedNotice = <M>(h: Html.H<M>, copied: ReadonlyArray<string>) =>
  Callout(h, {
    tone: "warning",
    title: "Check for secrets before sharing",
    children: [
      h.p(
        "These fields were copied directly. Remove passwords and other secrets, including those in URLs.",
      ),
      h.ul
        .attr("aria-label", "Copied as written")
        .class("list-inside list-disc text-xs wrap-anywhere")
        .children(copied.map((item) => h.li.key(item).children(item))),
    ],
  });

export interface Review {
  readonly open: boolean;
  readonly created: boolean;
  readonly base: string;
  readonly text: string;
  readonly root: Obj;
  readonly problems: ReadonlyArray<RecipeProblemAt>;
  readonly check: "idle" | "checking" | "checked" | "failed";
  readonly yamlOpen: boolean | null;
  readonly submitLabel: string;
  readonly saving: boolean;
  readonly problem: Problem | null;
  /** Why saving is not possible right now, such as someone else saving first. */
  readonly blocked: string | null;
  readonly description: string;
  readonly copied: ReadonlyArray<string>;
  readonly note: string | null;
}

const ReviewBody = (h: H, review: Review) => {
  const { base, text, root, created } = review;
  const changes = created ? [] : changesOf(draftOf(base).root, root);
  const lines = diffLines(base, text);
  const { added, removed } = countChanges(lines);
  const open = review.yamlOpen ?? (!created && changes.length === 0);
  const label = created ? "The YAML" : `The YAML: ${added} added, ${removed} removed`;
  return h.div
    .key("changes")
    .class("flex flex-col gap-3")
    .children(
      review.check === "failed"
        ? h.p
            .key("unchecked")
            .class("text-xs text-muted-foreground")
            .children("Could not check with the node. It checks again when you save.")
        : null,
      created
        ? h.p.key("words").class("text-sm").children(creationSummaryOf(root))
        : ChangeWords(h, root, changes, base, text),
      Fold(h, {
        key: "diff",
        open,
        onToggle: (next) => Message.ToggledYaml({ open: next }),
        root: h.div.class("flex flex-col"),
        head: (trigger) => [trigger(PlainButton(h).class(LINK)).children(FoldLink(h, open, label))],
        children: [h.div.class("pt-2").children(open ? RecipeDiffLines(h, lines) : null)],
      }),
    );
};

export const RecipeReview = (h: H, review: Review) => {
  const { problems, saving, created } = review;
  const fixing = problems.length > 0;
  return Dialog(h, {
    key: "review",
    open: review.open,
    wide: true,
    dismissible: !saving,
    title: fixing ? "Not ready to save" : created ? "Review the recipe" : "Review changes",
    ...(fixing ? {} : { description: review.description }),
    onClose: Message.ClosedReview(),
    body: () => [
      h.div
        .key("review")
        .class("flex flex-col gap-3")
        .children(
          review.problem === null
            ? null
            : h.div.key("problem").children(ProblemBanner(h, { error: review.problem })),
          review.blocked === null
            ? null
            : h.div
                .key("blocked")
                .children(InlineCallout(h, { tone: "warning", text: review.blocked })),
          review.check === "checking"
            ? h.p
                .key("checking")
                .attr("role", "status")
                .class("text-xs text-muted-foreground")
                .children("Checking with the node…")
            : null,
          review.copied.length === 0
            ? null
            : h.div.key("copied").children(CopiedNotice(h, review.copied)),
          review.note === null
            ? null
            : h.p.key("note").class("text-sm wrap-anywhere").children(review.note),
          fixing ? ProblemList(h, review.root, problems) : ReviewBody(h, review),
        ),
    ],
    footer: (dialog) => [
      DialogCancel(h, dialog, { label: "Keep editing", disabled: saving }),
      Button(h, {
        variant: "default",
        disabled: fixing || review.blocked !== null,
        loading: saving,
        onPress: Message.ClickedSave(),
        children: [review.submitLabel],
      }),
    ],
  });
};
