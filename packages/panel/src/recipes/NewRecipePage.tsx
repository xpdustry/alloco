/**
 * A recipe that is not saved yet: empty, a copy of another recipe, or drafted from a server
 * ("Save as recipe"). The same outline edits it; nothing reaches the node until Create.
 */
import { useQuery } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";

import { useCapability } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import { recipeQuery, unitRecipeDraftQuery, useCreateRecipe } from "../api/orgAdmin.ts";
import { Link } from "../navigation/Link.tsx";
import { navigate, paths, useLeaveGuard, useSearchParam } from "../navigation/router.ts";
import { metaOf } from "../navigation/routes.ts";
import { ConfirmDialog } from "../ui/ConfirmDialog.tsx";
import { EmptyState } from "../ui/EmptyState.tsx";
import { Loaded } from "../ui/Loaded.tsx";
import { Page } from "../ui/Page.tsx";
import { ProblemBanner } from "../ui/ProblemBanner.tsx";
import { PendingHeader } from "../ui/ScreenHeader.tsx";
import { draftOf, textAt, type Draft } from "./draft.ts";
import { copyYamlOf, creationOf, RECIPE_WRITE } from "./editor.ts";
import { DraftNotice, RecipeEditorView, type Saving } from "./Editor.tsx";
import { useRecipeEditor, type Seed } from "./model.ts";
import { ShareGroups } from "./ShareGroups.tsx";

/**
 * What a new recipe starts as: the fields the format needs, left for the form to fill in. Its kind
 * is written out, since a server keeps its kind for good.
 */
const EMPTY_RECIPE = `slug: ""
name: ""
kind: game
runtime:
  image: ""
  user: { uid: 1000, gid: 1000 }
`;

interface Start {
  readonly text: string;
  readonly seed?: Seed | undefined;
  readonly shareGroups?: ReadonlyArray<Schemas["ShareGroup"]>;
  readonly copied?: ReadonlyArray<string>;
  readonly notice?: ReactNode;
  /** What else Create sends, said again in the review. */
  readonly note?: ReactNode;
}

/**
 * What a draft starts from, taken once from an answer that is not stale, and kept for the draft's
 * life: a later refresh of the source changes nothing the draft or Create holds.
 */
const useStart = <T,>(
  query: {
    readonly data: T | undefined;
    readonly isSuccess: boolean;
    readonly isFetching: boolean;
    readonly isStale: boolean;
    readonly isFetchedAfterMount: boolean;
  },
  startOf: (data: T) => Start,
) => {
  const [start, setStart] = useState<Start | null>(null);
  // Only a read that succeeded: a cached answer counts while fresh, else once it is read again.
  const read =
    query.isSuccess && !query.isFetching && (query.isFetchedAfterMount || !query.isStale);
  if (start === null && read && query.data !== undefined) setStart(startOf(query.data));
  return start;
};

function NewRecipe({ start }: { readonly start: Start }) {
  const gate = useCapability(RECIPE_WRITE);
  const create = useCreateRecipe();
  const [draft, setDraft] = useState<Draft>(() => draftOf(start.text));
  const creation = creationOf(draft.root);
  const editor = useRecipeEditor({
    base: "",
    draft,
    onDraft: (next) => {
      // Clear errors from the previous draft.
      create.reset();
      setDraft(next);
    },
    readOnly: false,
    nodeChecks: gate.allowed,
    seed: start.seed,
    // Why Create cannot make the catalogue entry, at its field; the node's word wins there.
    extra: "problems" in creation ? creation.problems : [],
  });
  const leave = useLeaveGuard(draft.text !== start.text && !create.isSuccess);
  const title = textAt(editor.root, ["name"]).trim() || "New recipe";
  const saving: Saving = {
    label: "Create recipe",
    pending: create.isPending,
    error: create.error,
    blocked: gate.allowed ? null : gate.reason,
    description: "Organisations can create servers from this recipe if their policy allows it.",
    copied: start.copied,
    note: start.note,
    save: () => {
      // The review lists what stops an entry, so this only waits on a request in flight.
      if (!("entry" in creation) || create.isPending) return;
      const shareGroups = start.shareGroups;
      create.mutate(
        {
          ...creation.entry,
          yaml: draft.text,
          ...(shareGroups === undefined ? {} : { shareGroups: [...shareGroups] }),
        },
        {
          onSuccess: (made) => {
            leave.release();
            if (made !== undefined) navigate(paths.recipe(made.id), { replace: true });
          },
        },
      );
    },
  };
  return (
    <Page
      title={title}
      eyebrow={
        <Link to={paths.recipes} className="rounded-sm focus-ring hover:text-foreground">
          Recipes
        </Link>
      }
      up={metaOf({ page: "new-recipe" }).parent}
      phone={{ meta: "Recipes" }}
    >
      <RecipeEditorView
        editor={editor}
        label="Recipe YAML"
        saving={saving}
        notices={start.notice}
        onDiscard={null}
      />
      {leave.asking ? (
        <ConfirmDialog
          title="Discard this recipe?"
          confirmLabel="Discard recipe"
          cancelLabel="Keep editing"
          pending={false}
          onConfirm={leave.discard}
          onClose={leave.keep}
        >
          It has not been saved.
        </ConfirmDialog>
      ) : null}
    </Page>
  );
}

function FromServer({ unit }: { readonly unit: string }) {
  const draft = useQuery(unitRecipeDraftQuery(unit));
  const start = useStart(draft, (data) => ({
    text: data.yaml,
    // The node checked the draft as it sent it: its problems show at their fields.
    seed: { text: data.yaml, problems: data.problems },
    copied: data.copied,
    notice: <DraftNotice leftOut={data.leftOut} copied={data.copied} />,
  }));
  return start === null ? <Waiting query={draft} /> : <NewRecipe start={start} />;
}

function Copy({ recipe }: { readonly recipe: string }) {
  const source = useQuery(recipeQuery(recipe));
  const start = useStart(source, ({ recipe: from }) => {
    const copy = copyYamlOf(from);
    return {
      text: copy.text,
      shareGroups: from.shareGroups,
      note:
        from.shareGroups.length > 0 ? (
          <p className="flex flex-wrap items-center gap-2 text-sm">
            It also takes {from.name}&apos;s share groups: <ShareGroups groups={from.shareGroups} />
          </p>
        ) : undefined,
      notice: (
        <>
          <p className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
            A copy of {from.name}, revision {from.latestRevision.number}. Give it a new name and ID.
            {from.shareGroups.length > 0 ? (
              <>
                {" "}
                Its share groups come along: <ShareGroups groups={from.shareGroups} />
              </>
            ) : null}
          </p>
          {copy.problem === null ? null : (
            <p role="alert" className="text-sm text-destructive-foreground">
              {copy.problem}
            </p>
          )}
        </>
      ),
    };
  });
  return start === null ? <Waiting query={source} /> : <NewRecipe start={start} />;
}

/**
 * Until the source answers, fresh. An older copy never shows here: a failed read says so, with a
 * retry. The phone keeps its way back.
 */
function Waiting<T>({ query }: { readonly query: Parameters<typeof Loaded<T>>[0]["query"] }) {
  return (
    <>
      <PendingHeader label="New recipe" up={metaOf({ page: "new-recipe" }).parent} />
      <Loaded query={{ ...query, data: undefined }} className="m-6">
        {() => null}
      </Loaded>
    </>
  );
}

export function NewRecipePage() {
  const unit = useSearchParam("from");
  const copy = useSearchParam("copy");
  const gate = useCapability(RECIPE_WRITE);
  // Nothing is fetched, a server's draft least of all, until it is clear who is asking.
  if (gate.state === "checking")
    return <PendingHeader label="New recipe" up={metaOf({ page: "new-recipe" }).parent} />;
  if (gate.state === "failed")
    return (
      <>
        <PendingHeader label="New recipe" up={metaOf({ page: "new-recipe" }).parent} />
        <ProblemBanner
          className="m-4 desk:m-6"
          title="Could not check whether you may make recipes"
          error={gate.error}
          onRetry={gate.retry}
        />
      </>
    );
  if (gate.state === "denied")
    return (
      <>
        <PendingHeader label="New recipe" up={metaOf({ page: "new-recipe" }).parent} />
        <EmptyState icon="file" title="You cannot make recipes">
          {gate.reason} <Link to={paths.recipes}>Go to recipes</Link>
        </EmptyState>
      </>
    );
  if (unit !== null) return <FromServer key={`from:${unit}`} unit={unit} />;
  if (copy !== null) return <Copy key={`copy:${copy}`} recipe={copy} />;
  return <NewRecipe key="empty" start={{ text: EMPTY_RECIPE }} />;
}
