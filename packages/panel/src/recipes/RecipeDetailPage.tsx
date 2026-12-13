import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState, type Dispatch, type ReactNode, type SetStateAction } from "react";

import { useCapability, type Capability } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import { deleted } from "../api/gone.ts";
import {
  previousRevisionQuery,
  recipeQuery,
  recipeRevisionQuery,
  recipeRevisionsQuery,
  useUpdateRecipe,
} from "../api/orgAdmin.ts";
import { usePinned } from "../api/seen.ts";
import { Gone } from "../navigation/Gone.tsx";
import { Link } from "../navigation/Link.tsx";
import { holdsOnNode } from "../navigation/me.ts";
import {
  navigate,
  paths,
  replaceView,
  useLeaveGuard,
  useSearchParam,
} from "../navigation/router.ts";
import { FormDialog } from "../org/FormDialog.tsx";
import { Badge } from "../ui/Badge.tsx";
import { Button } from "../ui/Button.tsx";
import { Card, CardHeader } from "../ui/Card.tsx";
import { cn } from "../ui/cn.ts";
import { CodeArea, isSaveShortcut } from "../ui/CodeArea.tsx";
import { ConfirmDialog } from "../ui/ConfirmDialog.tsx";
import { Field, Input, Textarea } from "../ui/Field.tsx";
import { GatedButton } from "../ui/GatedButton.tsx";
import { Icon } from "../ui/Icons.tsx";
import { Loaded } from "../ui/Loaded.tsx";
import { LoadMore } from "../ui/LoadMore.tsx";
import { Menu } from "../ui/Menu.tsx";
import { Page, ScreenHeading } from "../ui/Page.tsx";
import { Pills } from "../ui/Pills.tsx";
import { ProblemBanner } from "../ui/ProblemBanner.tsx";
import { useIsMobile } from "../ui/shadcn/sidebar.tsx";
import { Tabs } from "../ui/Tabs.tsx";
import { Time } from "../ui/Time.tsx";
import { CreateRecipeDialog } from "./CreateRecipe.tsx";
import { DeleteRecipeDialog } from "./DeleteRecipe.tsx";
import { DeployButton, DeployNotice, useDeploy } from "./Deploy.tsx";
import {
  countsOf,
  diffLines,
  finalNewlineChange,
  lineKey,
  partsOf,
  type DiffLine,
} from "./diff.ts";
import {
  baseOf,
  editYaml,
  isBehind,
  MAX_NAME,
  parseShareGroups,
  RECIPE_WRITE,
  revertOf,
  savedEdit,
  shareGroupsText,
  shortHash,
  yamlOf,
  yamlProblemOf,
  yamlUpdateOf,
  type CompareTo,
  type YamlEdit,
} from "./editor.ts";
import { NodeStream } from "./NodeStream.tsx";
import { Overview } from "./Overview.tsx";
import { RecipeIcon } from "./RecipeIcon.tsx";

type Recipe = Schemas["Recipe"];
type Revision = Schemas["RecipeRevision"];
type Summary = Schemas["RecipeRevisionSummary"];

const ignore = () => undefined;

const focusButton = (button: HTMLButtonElement | null) => button?.focus();

function DiscardDialog({
  onKeep,
  onDiscard,
}: {
  readonly onKeep: () => void;
  readonly onDiscard: () => void;
}) {
  return (
    <ConfirmDialog
      title="Discard unsaved changes?"
      confirmLabel="Discard changes"
      cancelLabel="Keep editing"
      pending={false}
      onConfirm={onDiscard}
      onClose={onKeep}
    >
      Your changes to this recipe's YAML have not been saved.
    </ConfirmDialog>
  );
}

function BehindBanner({
  recipe,
  onLoadLatest,
}: {
  readonly recipe: Recipe;
  readonly onLoadLatest: () => void;
}) {
  return (
    <div
      role="status"
      className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-warning/30 bg-warning/10 px-3 py-2 text-xs text-warning-foreground"
    >
      <span>
        Revision #{recipe.latestRevision.number} was saved while you were editing. Copy your changes
        before loading it.
      </span>
      <Button size="sm" variant="ghost" onClick={onLoadLatest}>
        Load latest
      </Button>
    </div>
  );
}

function YamlActions({
  dirty,
  problem,
  gate,
  saving,
  behind,
  onReset,
  onSave,
}: {
  readonly dirty: boolean;
  readonly problem: string | null;
  readonly gate: Capability;
  readonly saving: boolean;
  readonly behind: boolean;
  readonly onReset: () => void;
  readonly onSave: () => void;
}) {
  return (
    <div className="flex flex-wrap items-center justify-end gap-2 pointer-coarse:[&_button]:min-h-10">
      {dirty && !behind ? (
        <Button size="sm" variant="ghost" disabled={saving} onClick={onReset}>
          Reset
        </Button>
      ) : null}
      <GatedButton
        gate={gate}
        size="sm"
        variant="default"
        disabled={!dirty || behind || problem !== null || saving}
        title="Save as a new revision (Ctrl or ⌘ + S)"
        loading={saving}
        onClick={onSave}
      >
        Save
      </GatedButton>
    </div>
  );
}

interface YamlProps {
  readonly recipe: Recipe;
  readonly edit: YamlEdit;
  readonly gate: Capability;
  readonly onEdit: Dispatch<SetStateAction<YamlEdit>>;
}

// Keep a dirty editor mounted when the user checks another tab.
function RecipeYaml({ active, ...props }: { readonly active: boolean } & YamlProps) {
  if (!active && props.edit === null) return null;
  return (
    <div
      hidden={!active}
      className={active ? "max-md:flex max-md:grow max-md:flex-col" : undefined}
    >
      <YamlCard {...props} />
    </div>
  );
}

function YamlCard({ recipe, edit, gate, onEdit }: YamlProps) {
  const update = useUpdateRecipe();
  const yaml = yamlOf(edit, recipe);
  const behind = isBehind(edit, recipe);
  const problem = edit === null ? null : yamlProblemOf(yaml, edit.base);
  const [reset, setReset] = useState(false);
  const save = () => {
    if (edit === null || behind || problem !== null || update.isPending) return;
    const sent = yamlUpdateOf(edit, recipe);
    update.mutate(
      { recipe: recipe.id, update: sent },
      {
        onSuccess: (data) => {
          // Preserve text typed during the in-flight save as edits against the newly saved revision.
          if (data === undefined) return;
          onEdit((current) => savedEdit(current, sent.yaml, data));
        },
      },
    );
  };
  return (
    <Card className="max-md:grow">
      <CardHeader
        title="Recipe YAML"
        description={gate.allowed ? "Use Edit details to change the catalogue name." : undefined}
        stack={false}
        className="px-4"
        actions={
          gate.allowed ? (
            <YamlActions
              dirty={edit !== null}
              problem={problem}
              gate={gate}
              saving={update.isPending}
              behind={behind}
              onReset={() => setReset(true)}
              onSave={save}
            />
          ) : (
            <span className="text-xs text-muted-foreground">Read-only</span>
          )
        }
      />
      <div
        className="flex min-w-0 flex-col max-md:grow"
        onKeyDown={(event) => {
          if (!isSaveShortcut(event)) return;
          event.preventDefault();
          if (gate.allowed) save();
        }}
      >
        {behind ? <BehindBanner recipe={recipe} onLoadLatest={() => setReset(true)} /> : null}
        {reset ? (
          <DiscardDialog
            onKeep={() => setReset(false)}
            onDiscard={() => {
              setReset(false);
              onEdit(null);
            }}
          />
        ) : null}
        {problem === null ? null : (
          <p
            role="alert"
            className="border-b px-4 py-2 text-xs wrap-anywhere text-destructive-foreground"
          >
            {problem}
          </p>
        )}
        <ProblemBanner error={update.error} />
        <CodeArea
          className="h-80 rounded-none border-0 max-md:grow md:h-136 dark:bg-transparent"
          label={`YAML of ${recipe.name}`}
          filename="recipe.yaml"
          text={yaml}
          readOnly={!gate.allowed}
          onChange={(next) => onEdit(editYaml(edit, recipe, next))}
        />
      </div>
    </Card>
  );
}

const SIGNS: Readonly<Record<DiffLine["kind"], string>> = { same: " ", removed: "-", added: "+" };

const LINE_LOOKS: Readonly<Record<DiffLine["kind"], string>> = {
  same: "",
  removed: "bg-destructive/10 text-destructive",
  added: "bg-success/10 text-success",
};

function DiffRow({ line }: { readonly line: DiffLine }) {
  return (
    <div className={cn("flex min-w-max", LINE_LOOKS[line.kind])}>
      <span className="w-10 shrink-0 pr-2 text-right text-muted-foreground tabular-nums select-none">
        {line.kind === "added" ? "" : line.before}
      </span>
      <span className="w-10 shrink-0 pr-2 text-right text-muted-foreground tabular-nums select-none">
        {line.kind === "removed" ? "" : line.after}
      </span>
      <span aria-hidden className="w-4 shrink-0 select-none">
        {SIGNS[line.kind]}
      </span>
      <span className="pr-4 whitespace-pre">{line.text}</span>
    </div>
  );
}

function Note({ children }: { readonly children: ReactNode }) {
  return <p className="px-3 py-6 text-center text-sm text-muted-foreground">{children}</p>;
}

function DiffView({ before, after }: { readonly before: Revision; readonly after: Revision }) {
  const lines = diffLines(before.yaml, after.yaml);
  const counts = countsOf(lines);
  const newline = finalNewlineChange(before.yaml, after.yaml);
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
        <span>
          Revision #{before.number} to #{after.number}
        </span>
        <span className="text-success tabular-nums">+{counts.added}</span>
        <span className="text-destructive tabular-nums">-{counts.removed}</span>
      </div>
      {newline === null ? null : (
        <p className="text-xs text-muted-foreground">
          {newline === "added"
            ? `Revision #${after.number} adds a trailing newline.`
            : `Revision #${after.number} removes the trailing newline.`}
        </p>
      )}
      {counts.added + counts.removed === 0 ? (
        <Note>
          {newline === null
            ? "No line differences between these revisions."
            : "Only the trailing newline changed."}
        </Note>
      ) : (
        <div className="max-h-128 overflow-auto rounded-lg border py-1 font-mono text-xs leading-5">
          {partsOf(lines).map((part) =>
            part.kind === "folded" ? (
              <div key={part.start} className="bg-muted/40 px-3 py-0.5 text-muted-foreground">
                {part.count} unchanged {part.count === 1 ? "line" : "lines"}
              </div>
            ) : (
              part.lines.map((line) => <DiffRow key={lineKey(line)} line={line} />)
            ),
          )}
        </div>
      )}
    </div>
  );
}

type View = "yaml" | "changes";

function RevertDialog({
  recipe,
  revision,
  dirty,
  onReverted,
  onClose,
}: {
  readonly recipe: Recipe;
  readonly revision: Revision;
  readonly dirty: boolean;
  readonly onReverted: () => void;
  readonly onClose: () => void;
}) {
  const update = useUpdateRecipe();
  // Pins the recipe revision when the dialog opens so concurrent saves fail with 409.
  const { base, revision: over } = usePinned(recipe);
  return (
    <ConfirmDialog
      title={`Revert to revision #${revision.number}?`}
      confirmLabel={`Revert to #${revision.number}`}
      pending={update.isPending}
      error={update.error}
      onClose={onClose}
      onConfirm={() =>
        update.mutate(
          {
            recipe: base.id,
            update: revertOf(revision, over),
          },
          { onSuccess: onReverted },
        )
      }
    >
      <p>
        This creates revision #{base.latestRevision.number + 1} using the YAML from #
        {revision.number}. Earlier revisions stay in history, and existing servers remain on their
        current revision.
      </p>
      {dirty ? <p>Your unsaved YAML edits will be discarded.</p> : null}
    </ConfirmDialog>
  );
}

function RevisionHeader({
  picked,
  isLatest,
  revertable,
  gate,
  onRevert,
  onClose,
}: {
  readonly picked: Summary;
  readonly isLatest: boolean;
  readonly revertable: boolean;
  readonly gate: Capability;
  readonly onRevert: (() => void) | null;
  readonly onClose: () => void;
}) {
  return (
    <CardHeader
      title={
        <>
          Revision #{picked.number}
          {isLatest ? <Badge tone="success">Latest</Badge> : null}
        </>
      }
      description={
        <span className="flex flex-wrap gap-x-3">
          <span className="font-mono">{shortHash(picked.hash)}</span>
          <Time at={picked.createdAt} />
        </span>
      }
      stack={revertable}
      actions={
        <>
          {revertable ? (
            <GatedButton
              gate={gate}
              size="sm"
              className="pointer-coarse:h-10"
              disabled={onRevert === null}
              onClick={onRevert ?? undefined}
            >
              <Icon name="history" />
              Revert to revision #{picked.number}
            </GatedButton>
          ) : null}
          <Button
            size="icon-sm"
            variant="ghost"
            className="pointer-coarse:size-10"
            ref={focusButton}
            aria-label="Close revision"
            onClick={onClose}
          >
            <Icon name="close" />
          </Button>
        </>
      }
    />
  );
}

function ViewControls({
  view,
  to,
  isLatest,
  hasPrevious,
  onView,
  onTo,
}: {
  readonly view: View;
  readonly to: CompareTo;
  readonly isLatest: boolean;
  readonly hasPrevious: boolean;
  readonly onView: (view: View) => void;
  readonly onTo: (to: CompareTo) => void;
}) {
  return (
    <div className="flex flex-wrap items-center gap-2 pointer-coarse:[&_button]:min-h-9">
      <Pills
        label="Show"
        value={view}
        choices={[
          { value: "yaml", label: "YAML" },
          { value: "changes", label: "Changes" },
        ]}
        onChange={onView}
      />
      {view === "changes" ? (
        <Pills
          label="Compare with"
          value={to}
          choices={[
            { value: "latest", label: "Compare with latest", disabled: isLatest },
            { value: "previous", label: "Compare with previous", disabled: !hasPrevious },
          ]}
          onChange={onTo}
        />
      ) : null}
    </div>
  );
}

const useRevision = (recipe: Recipe, id: string) => {
  const own = id === recipe.latestRevision.id;
  const query = useQuery({ ...recipeRevisionQuery(recipe.id, id), enabled: !own });
  return own
    ? {
        data: recipe.latestRevision,
        error: null,
        isError: false,
        isFetching: false,
        refetch: query.refetch,
      }
    : query;
};

function RevisionCard({
  recipe,
  revisions,
  picked,
  gate,
  onRevert,
  onClose,
}: {
  readonly recipe: Recipe;
  readonly revisions: ReadonlyArray<Summary>;
  readonly picked: Summary;
  readonly gate: Capability;
  readonly onRevert: (revision: Revision) => void;
  readonly onClose: () => void;
}) {
  const latest = recipe.latestRevision;
  const isLatest = picked.id === latest.id;
  const sameAsLatest = !isLatest && picked.hash === latest.hash;
  const [view, setView] = useState<View>(latest.number > 1 && !sameAsLatest ? "changes" : "yaml");
  const [to, setTo] = useState<CompareTo>(isLatest ? "previous" : "latest");
  const full = useRevision(recipe, picked.id);
  const loaded = full.data;

  return (
    <Card
      onKeyDown={(event) => {
        if (event.key === "Escape" && !event.defaultPrevented) onClose();
      }}
    >
      <RevisionHeader
        picked={picked}
        isLatest={isLatest}
        revertable={!isLatest && !sameAsLatest && gate.state !== "denied"}
        gate={gate}
        onRevert={loaded === undefined ? null : () => onRevert(loaded)}
        onClose={onClose}
      />
      <div className="flex flex-col gap-3 p-3 @lg:p-4">
        <ViewControls
          view={view}
          to={to}
          isLatest={isLatest}
          hasPrevious={picked.number > 1}
          onView={setView}
          onTo={setTo}
        />
        {sameAsLatest ? (
          <p className="text-xs text-muted-foreground">Identical to the latest revision.</p>
        ) : null}
        <Loaded query={full}>
          {(revision) =>
            view === "yaml" ? (
              <CodeArea
                label={`YAML of revision #${revision.number}`}
                filename="recipe.yaml"
                text={revision.yaml}
                readOnly
                onChange={ignore}
              />
            ) : (
              <Changes recipe={recipe} revisions={revisions} picked={revision} to={to} />
            )
          }
        </Loaded>
      </div>
    </Card>
  );
}

const FIRST_HAS_NONE = "This is the first revision, so there is no earlier revision to compare.";

function Changes({
  recipe,
  revisions,
  picked,
  to,
}: {
  readonly recipe: Recipe;
  readonly revisions: ReadonlyArray<Summary>;
  readonly picked: Revision;
  readonly to: CompareTo;
}) {
  const latest = recipe.latestRevision;
  if (to === "latest" && picked.id === latest.id) {
    return <Note>This is already the latest revision.</Note>;
  }
  if (to === "previous" && picked.number <= 1) return <Note>{FIRST_HAS_NONE}</Note>;
  const listed = baseOf(revisions, picked, latest, to);
  return listed === undefined ? (
    <UnlistedPrevious recipe={recipe} picked={picked} />
  ) : (
    <Compared recipe={recipe} picked={picked} base={listed.id} to={to} />
  );
}

function UnlistedPrevious({
  recipe,
  picked,
}: {
  readonly recipe: Recipe;
  readonly picked: Revision;
}) {
  const previous = useQuery(previousRevisionQuery(recipe.id, picked.id));
  return (
    <Loaded query={previous}>
      {(found) =>
        found === null ? (
          <Note>{FIRST_HAS_NONE}</Note>
        ) : (
          <Compared recipe={recipe} picked={picked} base={found.id} to="previous" />
        )
      }
    </Loaded>
  );
}

function Compared({
  recipe,
  picked,
  base,
  to,
}: {
  readonly recipe: Recipe;
  readonly picked: Revision;
  readonly base: string;
  readonly to: CompareTo;
}) {
  const other = useRevision(recipe, base);
  return (
    <Loaded query={other}>
      {(found) =>
        to === "latest" ? (
          <DiffView before={picked} after={found} />
        ) : (
          <DiffView before={found} after={picked} />
        )
      }
    </Loaded>
  );
}

function RevisionItem({
  restore,
  revision,
  latest,
  onPick,
}: {
  readonly restore: boolean;
  readonly revision: Summary;
  readonly latest: boolean;
  readonly onPick: () => void;
}) {
  return (
    <li>
      <button
        type="button"
        ref={restore ? focusButton : undefined}
        className="flex w-full items-center gap-3 px-4 py-2.5 text-left text-sm focus-ring-inset transition-colors hover:bg-muted/50 focus-visible:bg-muted/60"
        onClick={onPick}
      >
        <span className="w-10 shrink-0 font-medium tabular-nums">#{revision.number}</span>
        <span className="min-w-0 flex-1">
          <span className="block truncate font-mono text-xs">{shortHash(revision.hash)}</span>
          <Time at={revision.createdAt} className="block text-xs text-muted-foreground" />
        </span>
        {latest ? <Badge tone="success">Latest</Badge> : null}
      </button>
    </li>
  );
}

function RevisionList({
  returnTo,
  recipe,
  revisions,
  onPick,
}: {
  readonly recipe: Recipe;
  readonly revisions: ReadonlyArray<Summary>;
  readonly returnTo: string | null;
  readonly onPick: (revision: string) => void;
}) {
  return (
    <ul className="divide-y">
      {revisions.map((revision) => (
        <RevisionItem
          key={revision.id}
          restore={returnTo === revision.id}
          revision={revision}
          latest={revision.id === recipe.latestRevision.id}
          onPick={() => onPick(revision.id)}
        />
      ))}
    </ul>
  );
}

function DetailsDialog({
  recipe,
  onClose,
}: {
  readonly recipe: Recipe;
  readonly onClose: () => void;
}) {
  const update = useUpdateRecipe();
  // Pins the recipe revision when the dialog opens so concurrent renames fail with 409.
  const pinned = usePinned(recipe);
  const { base } = pinned;
  const [name, setName] = useState(recipe.name);
  const [groups, setGroups] = useState(shareGroupsText(recipe.shareGroups));
  const parsed = parseShareGroups(groups);
  const trimmed = name.trim();
  return (
    <FormDialog
      title={`Edit ${base.name}`}
      description="Changing the name or share groups does not modify the YAML or create a new revision."
      submitLabel="Save details"
      pending={update.isPending}
      ready={trimmed !== "" && trimmed.length <= MAX_NAME && "groups" in parsed}
      error={update.error}
      onSubmit={() => {
        if (!("groups" in parsed)) return;
        update.mutate(
          {
            recipe: base.id,
            update: { name: trimmed, shareGroups: [...parsed.groups], revision: pinned.revision },
          },
          { onSuccess: onClose },
        );
      }}
      onClose={onClose}
    >
      <Field label="Name">
        {(id) => (
          <Input
            id={id}
            data-autofocus
            maxLength={MAX_NAME}
            value={name}
            onChange={(event) => setName(event.target.value)}
          />
        )}
      </Field>
      <Field
        label="Share groups"
        hint="One name:gid entry per line."
        error={"problem" in parsed ? parsed.problem : null}
      >
        {(id, hint) => (
          <Textarea
            id={id}
            rows={4}
            spellCheck={false}
            aria-describedby={hint}
            placeholder="games:1000"
            className="font-mono"
            value={groups}
            onChange={(event) => setGroups(event.target.value)}
          />
        )}
      </Field>
    </FormDialog>
  );
}

type Asking =
  | { readonly kind: "duplicate" }
  | { readonly kind: "details" }
  | { readonly kind: "delete" }
  | { readonly kind: "revert"; readonly revision: Revision };

function AskDialog({
  asking,
  recipe,
  dirty,
  onReverted,
  onDeleted,
  onClose,
}: {
  readonly asking: Asking;
  readonly recipe: Recipe;
  readonly dirty: boolean;
  readonly onReverted: () => void;
  readonly onDeleted: () => void;
  readonly onClose: () => void;
}) {
  if (asking.kind === "duplicate") return <CreateRecipeDialog source={recipe} onClose={onClose} />;
  if (asking.kind === "details") return <DetailsDialog recipe={recipe} onClose={onClose} />;
  if (asking.kind === "delete") {
    return <DeleteRecipeDialog recipe={recipe} onDeleted={onDeleted} onClose={onClose} />;
  }
  return (
    <RevertDialog
      recipe={recipe}
      revision={asking.revision}
      dirty={dirty}
      onReverted={onReverted}
      onClose={onClose}
    />
  );
}

type Tab = "overview" | "yaml" | "revisions";

const tabOf = (view: string | null): Tab =>
  view === "yaml" || view === "revisions" ? view : "overview";

function Actions({
  recipe,
  gate,
  ask,
  dirty,
}: {
  readonly recipe: Recipe;
  readonly gate: Capability;
  readonly ask: (asking: Asking) => void;
  readonly dirty: boolean;
}) {
  const blocked = { disabled: !gate.allowed, reason: gate.reason };
  return (
    <Menu
      align="end"
      label={`Actions for ${recipe.name}`}
      className="pointer-coarse:size-10"
      entries={[
        {
          key: "details",
          icon: "edit",
          label: "Edit details",
          onSelect: () => ask({ kind: "details" }),
          ...blocked,
        },
        {
          key: "copy",
          icon: "copy",
          label: "Duplicate",
          onSelect: () => ask({ kind: "duplicate" }),
          disabled: dirty || !gate.allowed,
          reason: dirty ? "Save or discard your YAML edits first." : gate.reason,
        },
        {
          key: "delete",
          icon: "trash",
          label: "Delete",
          danger: true,
          group: "delete",
          onSelect: () => ask({ kind: "delete" }),
          ...blocked,
        },
      ]}
    />
  );
}

function RecipeTabs({
  tab,
  dirty,
  onChange,
}: {
  readonly tab: Tab;
  readonly dirty: boolean;
  readonly onChange: (tab: Tab) => void;
}) {
  return (
    <Tabs<Tab>
      label="Recipe"
      items={[
        { id: "overview", label: "Overview" },
        {
          id: "yaml",
          label: dirty ? (
            <span className="flex items-center gap-1.5">
              YAML <span className="size-1.5 rounded-full bg-warning-foreground" />
              <span className="sr-only">Unsaved changes</span>
            </span>
          ) : (
            "YAML"
          ),
        },
        { id: "revisions", label: "Revisions" },
      ]}
      value={tab}
      onChange={onChange}
    />
  );
}

const deploymentBlocker = (edit: YamlEdit, shown: Summary | undefined, recipe: Recipe) => {
  if (edit) return "Save or discard your YAML edits first.";
  if (shown && shown.id !== recipe.latestRevision.id)
    return "Only the latest revision can be deployed.";
  return null;
};

function BackToRecipes() {
  return (
    <Link
      to={paths.recipes}
      aria-label="Back to recipes"
      className="inline-flex size-11 shrink-0 items-center justify-center rounded-lg text-muted-foreground focus-ring active:bg-accent"
    >
      <Icon name="chevronLeft" className="size-5" />
    </Link>
  );
}

function RecipeDetail({
  org,
  recipe,
  cursor,
  me,
}: {
  readonly recipe: Recipe;
  readonly cursor: string;
  readonly me: Schemas["Me"];
  readonly org: string | null;
}) {
  const gate = useCapability(RECIPE_WRITE);
  const deploy = useDeploy(org);
  const mobile = useIsMobile();
  const tab = tabOf(useSearchParam("tab"));
  const revisions = useInfiniteQuery(recipeRevisionsQuery(recipe.id));
  const [edit, setEdit] = useState<YamlEdit>(null);
  const [picked, setPicked] = useState<string | null>(null);
  const [returnTo, setReturnTo] = useState<string | null>(null);
  const closeRevision = () => {
    setReturnTo(picked);
    setPicked(null);
  };
  const [asking, setAsking] = useState<Asking | null>(null);
  const leave = useLeaveGuard(edit !== null);
  const list = revisions.data?.pages.flatMap((page) => page.revisions) ?? [];
  const shown = list.find((revision) => revision.id === picked);
  const actions = (
    <>
      <DeployButton
        primary
        recipe={recipe}
        deploy={deploy}
        blocked={deploymentBlocker(edit, tab === "revisions" ? shown : undefined, recipe)}
      />
      {holdsOnNode(me, "node", "write") ? (
        <Actions recipe={recipe} gate={gate} ask={setAsking} dirty={edit !== null} />
      ) : null}
    </>
  );
  const revisionView = () =>
    shown === undefined ? (
      <Card>
        <CardHeader title="Revisions" count={recipe.latestRevision.number} />
        <Loaded query={revisions} className="m-4">
          {() => (
            <RevisionList returnTo={returnTo} recipe={recipe} revisions={list} onPick={setPicked} />
          )}
        </Loaded>
        <LoadMore query={revisions} />
      </Card>
    ) : (
      <RevisionCard
        key={shown.id}
        recipe={recipe}
        revisions={list}
        picked={shown}
        gate={gate}
        onRevert={(revision) => setAsking({ kind: "revert", revision })}
        onClose={closeRevision}
      />
    );
  return (
    <Page
      headerClassName="flex-row flex-wrap items-center justify-between gap-2 -mb-3 max-sm:[&>div:first-child]:gap-2 max-sm:[&>div:last-child]:gap-0 max-sm:[&>div:last-child]:max-w-full"
      title={recipe.name}
      icon={<RecipeIcon recipe={recipe} large />}
      description={
        <>
          <span className="text-xs">Revision {recipe.latestRevision.number}</span>
          <Time className="text-xs" at={recipe.latestRevision.createdAt} />
        </>
      }
      actions={actions}
      compactHeader={
        mobile && (
          <header className="flex min-h-13 items-center gap-1.5 px-1.5 pt-1">
            <BackToRecipes />
            <div className="min-w-0 flex-1">
              <div className="flex gap-2 text-2xs text-muted-foreground">
                <span className="shrink-0">Revision {recipe.latestRevision.number}</span>
                <Time className="truncate" at={recipe.latestRevision.createdAt} />
              </div>
              <ScreenHeading className="text-base leading-5 font-semibold wrap-anywhere">
                {recipe.name}
              </ScreenHeading>
            </div>
            <div className="flex max-w-1/2 shrink-0 items-center">{actions}</div>
          </header>
        )
      }
    >
      <NodeStream me={me} cursor={cursor} />
      <div className="max-md:px-2.5 max-md:rule-below md:contents max-md:[&_[data-slot=tabs-list]]:h-11 max-md:[&_[data-slot=tabs-list]]:w-full max-md:[&_[role=tab]]:flex-1 max-md:[&_[role=tab]]:after:bg-brand">
        <RecipeTabs
          tab={tab}
          dirty={edit !== null}
          onChange={(next) => {
            setReturnTo(null);
            replaceView("tab", next === "overview" ? null : next);
          }}
        />
      </div>
      <DeployNotice deploy={deploy} />
      {tab === "overview" ? <Overview recipe={recipe} /> : null}
      <RecipeYaml
        active={tab === "yaml"}
        recipe={recipe}
        edit={edit}
        gate={gate}
        onEdit={setEdit}
      />
      {tab === "revisions" ? revisionView() : null}
      {asking === null ? null : (
        <AskDialog
          asking={asking}
          recipe={recipe}
          dirty={edit !== null}
          onReverted={() => {
            setEdit(null);
            setPicked(null);
            setAsking(null);
          }}
          onDeleted={() => {
            setEdit(null);
            leave.discard();
            navigate(paths.recipes, { replace: true });
          }}
          onClose={() => setAsking(null)}
        />
      )}
      {leave.asking ? <DiscardDialog onKeep={leave.keep} onDiscard={leave.discard} /> : null}
    </Page>
  );
}

export function RecipeDetailPage({
  org,
  me,
  recipe,
}: {
  readonly me: Schemas["Me"];
  readonly org: string | null;
  readonly recipe: string;
}) {
  const client = useQueryClient();
  const snapshot = useQuery(recipeQuery(recipe));
  const gone = (
    <Gone
      what="Recipe"
      name={snapshot.data?.recipe.name}
      back={{ to: paths.recipes, label: "Go to recipes" }}
    />
  );
  // Short-circuit when this client deleted the recipe so the page renders Gone instead of loading forever.
  if (deleted(client, recipe)) return gone;
  return (
    <>
      {!snapshot.data ? (
        <div className="p-1.5 md:hidden">
          <BackToRecipes />
        </div>
      ) : null}
      <Loaded query={snapshot} gone={gone} className="m-6">
        {(data) => <RecipeDetail org={org} recipe={data.recipe} cursor={data.cursor} me={me} />}
      </Loaded>
    </>
  );
}
