import { Catalog } from "@alloco/contract";
import * as Layer from "effect/Layer";
import { AsyncResult } from "effect/reactivity";
import * as Schema from "effect/Schema";
import { Command, Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { ToastProvider } from "effect/ui/kit";

import { GetUnit } from "../api/queries.ts";
import { RetryReads } from "../api/refetch.ts";
import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import { CheckAccess, GetRecipe, GetRecipeRevision } from "../api/sharedQueries.ts";
import { Badge } from "../ui/Badge.ts";
import { Button } from "../ui/Button.ts";
import { ProblemBanner } from "../ui/Callout.ts";
import { cn } from "../ui/cn.ts";
import { ConfirmDialog } from "../ui/ConfirmDialog.ts";
import { CopyValue } from "../ui/CopyValue.ts";
import { EmptyState } from "../ui/EmptyState.ts";
import { FilterField } from "../ui/FilterField.ts";
import { Group } from "../ui/Group.ts";
import { Hint } from "../ui/Hint.ts";
import { Icon } from "../ui/Icons.ts";
import { Menu } from "../ui/Menu.ts";
import { notice } from "../ui/notices.ts";
import { Problem, problemOf } from "../ui/problem.ts";
import { COLUMN_ROW, nextSort, Sort, SortedTable, sortedRows } from "../ui/SortedTable.ts";
import { pinnedRevisionArgs, UnitRecipeApiLive } from "./unitRecipeApi.ts";
import { fixedNames, recipeIn, recipeVariables } from "./unitRecipeFacts.ts";
import { type Right, RightNote, rightsOf } from "./unitRights.ts";
import { UnitSecretValue } from "./UnitSecretValue.ts";
import { sectionColumn, UnitSectionRead } from "./UnitSectionRead.ts";
import { UnitContextLive, UnitSectionsClient } from "./unitSectionsApi.ts";
import { VariableDialog } from "./unitVariableDialogs.ts";
import { VariableAction } from "./unitVariableDraft.ts";
import {
  filterChoices,
  filteredRows,
  VariableFilter,
  type VariableRow,
  variableRows,
} from "./unitVariableRows.ts";
import {
  EditVariable,
  ListProjectVariables,
  ListUnitVariables,
  UnitVariablesApiLive,
  VariableOwner,
} from "./unitVariablesApi.ts";

const VariableStep = Schema.Literals([...VariableAction.literals, "remove"]);

const UnitVariablesMessage = UiSchema.TaggedEnum({
  UpdatedSearch: { search: Schema.String },
  PickedFilter: { filter: VariableFilter },
  ClickedClearFilters: {},
  ClickedSort: { by: Schema.String },
  PickedAction: {
    step: VariableStep,
    key: Schema.String,
    revision: Catalog.Variable.fields.revision.pipe(Schema.NullOr),
  },
  ClosedDialog: { saved: Schema.Boolean },
  ConfirmedRemove: { revision: Catalog.Variable.fields.revision },
  SucceededRemove: { key: Schema.String },
  FailedRemove: { problem: Problem },
  ClickedRetry: {},
});
type UnitVariablesMessage = typeof UnitVariablesMessage.Type;
type H = Html.H<UnitVariablesMessage>;

const UNIT_ACTIONS = ["config.write", "secret.write", "secret.reveal"] as const;
const PROJECT_ACTIONS = ["secret.reveal"] as const;

const isStep = Schema.is(VariableStep);
const isFilter = Schema.is(VariableFilter);

const CELL = "h-10 cell-inset align-middle wrap-anywhere pointer-coarse:h-11";

const SOURCES = {
  Project: { icon: "folder", hint: "Inherited from the project." },
  Server: { icon: "server", hint: "Defined on this server." },
  Override: {
    icon: "layers",
    hint: "This server uses its own value instead of the project value.",
  },
} as const;

const UNMASKED = {
  short: "Too short or simple to hide in logs",
  long: "Too long to hide in every form in logs",
};

const RowValue = (h: H, { variable, owner }: VariableRow, mayReveal: boolean) => {
  if (variable.kind === "secret")
    return h.div.class("grid min-w-0 gap-1").children(
      UnitSecretValue(h, {
        key: `${variable.id}-${variable.revision}-secret`,
        props: { owner, name: variable.key, mayReveal },
      }),
      variable.unmasked === undefined
        ? null
        : h.span.class("text-xs text-muted-foreground").children(UNMASKED[variable.unmasked]),
    );
  return variable.value === null || variable.value === ""
    ? h.span
        .class(
          "text-xs text-muted-foreground italic phone:inline-flex phone:min-h-9 phone:items-center",
        )
        .children("Empty")
    : CopyValue(h, {
        key: `${variable.id}-value`,
        props: {
          text: variable.value,
          what: `${variable.key} value`,
          long: "unfold",
          look: "phone:text-muted-foreground",
        },
      });
};

const NAME_COLUMN = "w-52 @2xl/group:w-3/10";
const VARIABLE_TABLE =
  "table-fixed text-xs @max-xl/group:block @max-xl/group:[&>tbody]:block @max-xl/group:[&>thead]:hidden";

interface TableOptions {
  readonly showSource: boolean;
  readonly writes: { readonly value: boolean; readonly secret: boolean };
  readonly mayReveal: (owner: VariableOwner) => boolean;
}

const VariableRowView = (h: H, row: VariableRow, options: TableOptions) => {
  const { variable, source, isFixed } = row;
  const { writes, showSource } = options;
  const mayWriteAny = writes.value || writes.secret;
  const isInherited = showSource && source === "Project";
  const actions = isInherited
    ? [{ value: "override", label: "Override…", icon: "plus", disabled: !mayWriteAny } as const]
    : [
        {
          value: "edit",
          label: variable.kind === "secret" ? "Replace…" : "Edit…",
          icon: "edit",
          disabled: !writes[variable.kind],
        } as const,
        {
          value: "remove",
          label: source === "Override" ? "Use project value…" : "Remove…",
          icon: source === "Override" ? "folder" : "trash",
          danger: source !== "Override",
          disabled: !writes[variable.kind],
        } as const,
      ];
  return h.tr
    .key(`${row.owner.id}:${variable.key}`)
    .class(
      cn(
        COLUMN_ROW,
        "copy-room @max-xl/group:grid @max-xl/group:grid-cols-label-value @max-xl/group:items-center @max-xl/group:gap-x-3 @max-xl/group:gap-y-1 @max-xl/group:px-4 @max-xl/group:py-2 phone:@max-xl/group:gap-y-0 phone:@max-xl/group:py-1 @max-xl/group:[&>td]:h-auto @max-xl/group:[&>td]:px-0",
      ),
    )
    .children(
      h.td
        .class(cn(CELL, "@max-xl/group:min-w-0", !showSource && "@max-xl/group:col-span-2"))
        .children(
          h.div
            .class(
              cn(
                "flex min-w-0 items-center gap-2",
                mayWriteAny && !showSource && "@max-xl/group:me-8 phone:@max-xl/group:me-10",
              ),
            )
            .children(
              CopyValue(h, {
                key: `${variable.id}-name`,
                props: {
                  text: variable.key,
                  what: `${variable.key} name`,
                  long: "unfold",
                  look: "phone:font-semibold",
                },
              }),
              isFixed
                ? Hint(h, {
                    key: `${variable.id}-fixed`,
                    props: {
                      text: `The recipe runs a fixed value of ${variable.key} instead, so this one has no effect.`,
                      look: "inline-flex shrink-0 rounded-full focus-ring",
                    },
                    slots: {
                      content: [Badge(h, { variant: "warning" }).children("Hidden by recipe")],
                    },
                  })
                : null,
            ),
        ),
      h.td
        .class(
          cn(
            CELL,
            "@max-xl/group:col-span-2 @max-xl/group:row-start-2 @max-xl/group:min-w-0 @xl/group:py-2",
          ),
        )
        .children(RowValue(h, row, options.mayReveal(row.owner))),
      showSource
        ? h.td
            .class(
              cn(
                CELL,
                "@max-xl/group:col-start-2 @max-xl/group:row-start-1",
                mayWriteAny && "@max-xl/group:me-8 phone:@max-xl/group:me-10",
              ),
            )
            .children(
              Hint(h, {
                key: `${variable.id}-source`,
                props: {
                  text: SOURCES[source].hint,
                  look: cn(
                    "inline-flex cursor-help items-center gap-1.5 rounded text-xs text-muted-foreground focus-ring",
                    source === "Override" && "text-primary",
                  ),
                },
                slots: { content: [Icon(h, SOURCES[source].icon, "size-3.5"), source] },
              }),
            )
        : null,
      mayWriteAny
        ? h.td
            .class(
              cn(
                CELL,
                "text-right @max-xl/group:absolute @max-xl/group:top-1.5 @max-xl/group:right-4 phone:@max-xl/group:top-2.5",
              ),
            )
            .children(
              Menu(h, {
                key: `${variable.id}-menu`,
                props: {
                  endsRow: true,
                  label: `Actions for ${variable.key}`,
                  align: "end",
                  entries: actions,
                },
                onEmit: {
                  Picked: ({ value }) =>
                    isStep(value)
                      ? UnitVariablesMessage.PickedAction({
                          step: value,
                          key: variable.key,
                          revision: variable.revision,
                        })
                      : undefined,
                },
                slots: { trigger: [], footer: [] },
              }),
            )
        : null,
    );
};

const SORTS: Readonly<Record<string, (row: VariableRow) => string>> = {
  Name: ({ variable }) => variable.key,
  Source: ({ source }) => source,
};

const VariableTable = (
  h: H,
  rows: ReadonlyArray<VariableRow>,
  options: TableOptions & { readonly sort: Sort },
) =>
  SortedTable(h, {
    label: "Variables",
    layout: "columns",
    className: VARIABLE_TABLE,
    columns: [
      { id: "Name", label: "Name", sorts: true, className: NAME_COLUMN },
      { id: "Value", label: "Value" },
      ...(options.showSource
        ? [{ id: "Source", label: "Source", sorts: true, className: "w-32" }]
        : []),
      ...(options.writes.value || options.writes.secret
        ? [
            {
              id: "Actions",
              label: "Actions",
              hidden: true,
              className: "w-14 pointer-coarse:w-17",
            },
          ]
        : []),
    ],
    sort: options.sort,
    onSort: (by) => UnitVariablesMessage.ClickedSort({ by }),
    rows: sortedRows(rows, options.sort, SORTS).map((row) => VariableRowView(h, row, options)),
  });

const FilterBar = (
  h: H,
  rows: ReadonlyArray<VariableRow>,
  search: string,
  filter: VariableFilter,
) => {
  const choices = filterChoices(rows, filter);
  return h.div.class("contents").children(
    FilterField(h, {
      label: "Search variables",
      placeholder: "Search names",
      value: search,
      onUpdate: (next) => UnitVariablesMessage.UpdatedSearch({ search: next }),
      className: "min-w-0 flex-1 @3xl/group:w-56 @3xl/group:flex-none",
    }),
    choices.length < 2
      ? null
      : Menu(h, {
          key: "filter",
          props: {
            label: `Filter variables, ${filter}`,
            align: "end",
            look: cn(
              "touch-target relative inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg border px-2 text-xs focus-ring hover:bg-accent pointer-coarse:h-11",
              filter !== "All" && "border-primary/30 bg-primary/10 text-primary",
            ),
            entries: choices.map(({ key, count }) => ({
              value: key,
              label: key === "All" ? "All variables" : key,
              detail: `${count}`,
              checked: key === filter,
            })),
          },
          onEmit: {
            Picked: ({ value }) =>
              isFilter(value) ? UnitVariablesMessage.PickedFilter({ filter: value }) : undefined,
          },
          slots: {
            trigger: [Icon(h, "sliders", "size-3.5"), filter, Icon(h, "chevronDown", "size-3.5")],
            footer: [],
          },
        }),
  );
};

const builtinWords = ({ overridden, unavailable, value }: Catalog.BuiltinVariable) =>
  overridden
    ? "Overridden by a variable"
    : (unavailable ?? (value === null ? "Unavailable" : null));

const BuiltinGroup = (h: H, builtins: ReadonlyArray<Catalog.BuiltinVariable>) =>
  Group(h, {
    id: h.id("builtins"),
    title: "Built-in variables",
    icon: "lock",
    count: `${builtins.length}`,
    about: [
      "Values for the next start. Use ",
      h.code("{{NAME}}"),
      " in managed files or ",
      h.code("$NAME"),
      " in shell scripts. Published recipe ports use ",
      h.code.class("wrap-anywhere").children("ALLOCO_PORT_<NAME>"),
      ".",
    ],
    children: [
      SortedTable(h, {
        label: "Built-in variables",
        layout: "columns",
        className: VARIABLE_TABLE,
        columns: [
          { id: "Name", label: "Name", className: NAME_COLUMN },
          { id: "Value", label: "Value" },
        ],
        rows: builtins.map((builtin) => {
          const quiet = builtinWords(builtin);
          return h.tr
            .key(builtin.key)
            .class(
              cn(
                COLUMN_ROW,
                "copy-room @max-xl/group:grid @max-xl/group:gap-y-0.5 @max-xl/group:px-4 @max-xl/group:py-1 @max-xl/group:[&>td]:h-auto @max-xl/group:[&>td]:min-w-0 @max-xl/group:[&>td]:px-0",
              ),
            )
            .children(
              h.td.class(CELL).children(
                CopyValue(h, {
                  key: `${builtin.key}-builtin-name`,
                  props: { text: builtin.key, what: `${builtin.key} name`, long: "unfold" },
                }),
              ),
              h.td.class(cn(CELL, "py-1 @max-xl/group:pt-0")).children(
                h.div.class("flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1").children(
                  quiet !== null || builtin.value === null
                    ? h.span.class("text-muted-foreground").children(quiet)
                    : CopyValue(h, {
                        key: `${builtin.key}-builtin-value`,
                        props: {
                          text: builtin.value,
                          what: `${builtin.key} value`,
                          long: "unfold",
                        },
                      }),
                  builtin.fixed
                    ? h.span
                        .class("text-muted-foreground")
                        .children("Recipe sets the environment value")
                    : null,
                ),
              ),
            );
        }),
      }),
    ],
  });

const isWithheld = (result: AsyncResult.AsyncResult<unknown, unknown>) => {
  if (!AsyncResult.isFailure(result)) return false;
  const { status } = problemOf(result.cause);
  return status === 403 || status === 404;
};

const removeWords = (options: {
  readonly isOverride: boolean;
  readonly isSecret: boolean;
  readonly hasMoved: boolean;
}) =>
  [
    ...(options.hasMoved ? ["This variable changed after you opened this dialog."] : []),
    options.isOverride
      ? "This server uses the project value the next time it starts."
      : "A running server keeps the current value until it restarts.",
    ...(options.isSecret ? ["You must enter the secret again to restore it."] : []),
  ].join(" ");

const InheritedFailed = (h: H, read: { readonly cause: unknown; readonly waiting: boolean }) =>
  h.div.class("p-4 pb-0").children(
    ProblemBanner(h, {
      title: "Could not load the variables inherited from the project",
      raised: false,
      error: read.cause,
      retry: {
        onPress: UnitVariablesMessage.ClickedRetry(),
        pending: read.waiting,
      },
    }),
  );

const NoVariables = (h: H, isUnit: boolean) =>
  EmptyState(h, {
    icon: "key",
    title: isUnit ? "No custom variables yet" : "No variables yet",
    description: isUnit
      ? "Add a variable for this server or set a shared value in the project."
      : "Project variables are shared by all servers in this project.",
    className: "py-6",
  });

const NoMatch = (h: H) =>
  h.div
    .class("flex flex-wrap items-center justify-center gap-3 p-5 text-sm text-muted-foreground")
    .children(
      h.span.attr("role", "status").children("No matching variables."),
      Button(h, {
        size: "sm",
        onPress: UnitVariablesMessage.ClickedClearFilters(),
        children: ["Clear filters"],
      }),
    );

const VariablesModel = Schema.Struct({
  search: Schema.String,
  filter: VariableFilter,
  sort: Sort,
  step: Schema.NullOr(VariableStep),
  action: VariableAction,
  key: Schema.String,
  revision: Catalog.Variable.fields.revision.pipe(Schema.NullOr),
  removing: Schema.Boolean,
  problem: Schema.NullOr(Problem),
});
type VariablesModel = typeof VariablesModel.Type;

const RemoveDialog = (
  h: H,
  { step, revision, removing, problem }: VariablesModel,
  removed: Catalog.Variable,
  isOverride: boolean,
) =>
  ConfirmDialog(h, {
    key: `remove-${removed.id}`,
    props: {
      open: step === "remove",
      title: isOverride ? `Use the project value for ${removed.key}?` : `Remove ${removed.key}?`,
      description: removeWords({
        isOverride,
        isSecret: removed.kind === "secret",
        hasMoved: removed.revision !== revision,
      }),
      confirmLabel: isOverride ? "Remove override" : "Remove",
      pending: removing,
      problem,
    },
    onEmit: {
      Confirmed: () => UnitVariablesMessage.ConfirmedRemove({ revision: removed.revision }),
      Closed: () => UnitVariablesMessage.ClosedDialog({ saved: false }),
    },
  });

const UnitVariablesPanelNoDeps = Html.component({
  name: "UnitVariablesPanel",
  props: Schema.Struct({ owner: VariableOwner }),
  model: VariablesModel,
  message: UnitVariablesMessage,
  queries: {
    unit: {
      query: GetUnit,
      args: ({ props: { owner } }) =>
        owner.kind === "unit" ? { params: { unitId: owner.id } } : undefined,
    },
    own: {
      query: ListUnitVariables,
      args: ({ props: { owner } }) =>
        owner.kind === "unit" ? { params: { unitId: owner.id } } : undefined,
    },
    project: {
      query: ListProjectVariables,
      args: ({ props: { owner }, queries }) => {
        const projectId =
          owner.kind === "project" ? owner.id : retainedQueryValue(queries.unit)?.unit.projectId;
        return projectId === undefined ? undefined : { params: { projectId } };
      },
    },
    pinned: {
      query: GetRecipeRevision,
      args: ({ queries }) => pinnedRevisionArgs(retainedQueryValue(queries.unit)?.unit),
    },
    recipe: {
      query: GetRecipe,
      args: ({ queries }) => {
        const unit = retainedQueryValue(queries.unit)?.unit;
        return unit === undefined ||
          unit.recipeId === null ||
          pinnedRevisionArgs(unit) !== undefined
          ? undefined
          : { params: { recipeId: unit.recipeId } };
      },
    },
    rights: {
      query: CheckAccess,
      args: ({ props: { owner } }) => ({
        checks: UNIT_ACTIONS.map((action) => ({
          action,
          targets: { scope: `${owner.kind}:${owner.id}` as const },
        })),
      }),
    },
    projectRights: {
      query: CheckAccess,
      args: ({ queries }) => {
        const unit = retainedQueryValue(queries.unit)?.unit;
        return unit === undefined
          ? undefined
          : {
              checks: PROJECT_ACTIONS.map((action) => ({
                action,
                targets: { scope: `project:${unit.projectId}` as const },
              })),
            };
      },
    },
  },
}).make({
  init: () => ({
    search: "",
    filter: "All" as const,
    sort: null,
    step: null,
    action: "add" as const,
    key: "",
    revision: null,
    removing: false,
    problem: null,
  }),
  update: {
    UpdatedSearch: ($, { search }) => $.evolve({ search }),
    PickedFilter: ($, { filter }) => $.evolve({ filter }),
    ClickedSort: ($, { by }) => $.evolve({ sort: nextSort($.model.sort, by) }),
    ClickedClearFilters: ($) => $.evolve({ search: "", filter: "All" }),
    PickedAction: ($, { step, key, revision }) =>
      $.evolve({
        step,
        key,
        revision,
        problem: null,
        ...(step === "remove" ? {} : { action: step }),
      }),
    ClosedDialog: ($, { saved }) => {
      if ($.model.removing) return $.model;
      return $.evolve(saved ? { step: null, search: "", filter: "All" } : { step: null });
    },
    ConfirmedRemove: ($, { revision }) => {
      const { key, removing } = $.model;
      if (removing) return $.model;
      return $.evolve({ removing: true, problem: null }).run(
        EditVariable.make({
          owner: $.props.owner,
          change: { op: "remove", key, revision },
        }).pipe(
          Command.match({
            onSuccess: () => UnitVariablesMessage.SucceededRemove({ key }),
            onFailure: (problem) => UnitVariablesMessage.FailedRemove({ problem }),
          }),
        ),
      );
    },
    SucceededRemove: ($, { key }) =>
      $.evolve({ removing: false, step: null }).send(
        ToastProvider,
        notice("success", `${key} removed`),
      ),
    FailedRemove: ($, { problem }) => $.evolve({ removing: false, problem }),
    ClickedRetry: ($) => $.run(RetryReads.make().pipe(Command.asNoop)),
  },
  view: (h, model) => {
    const { queries } = h;
    const { owner } = h.props;
    const right = rightsOf(queries.rights, UNIT_ACTIONS);
    const projectRight = rightsOf(queries.projectRights, PROJECT_ACTIONS);
    const writes = {
      value: right("config.write").allowed,
      secret: right("secret.write").allowed,
    };
    const mayWrite: Right = writes.secret
      ? { allowed: true, missing: null }
      : right("config.write");
    const isUnit = owner.kind === "unit";
    const inherited = isUnit ? (retainedQueryValue(queries.project)?.variables ?? []) : [];
    const projectId = retainedQueryValue(queries.unit)?.unit.projectId;
    const inheritedFrom: VariableOwner =
      projectId === undefined ? owner : { kind: "project", id: projectId };
    const yaml =
      retainedQueryValue(queries.pinned)?.revision.yaml ??
      retainedQueryValue(queries.recipe)?.recipe.latestRevision.yaml;
    const recipe = yaml === undefined ? null : recipeIn(yaml);
    const fixed = recipe === null ? [] : fixedNames(recipe);
    const own = retainedQueryValue(isUnit ? queries.own : queries.project)?.variables ?? [];
    const builtins = retainedQueryValue(queries.own)?.builtins ?? [];
    const rows = variableRows({ owner, inheritedFrom, own, inherited, fixed });
    const shown = filteredRows(rows, model.filter, model.search);
    const removed = own.find(({ key }) => key === model.key);
    const isOverride = inherited.some(({ key }) => key === model.key);
    const lostInherited =
      isUnit && AsyncResult.isFailure(queries.project) && !isWithheld(queries.project)
        ? queries.project
        : null;
    const read: AsyncResult.AsyncResult<unknown, unknown> = isUnit ? queries.own : queries.project;
    return sectionColumn(h).children(
      Group(h, {
        id: h.id("variables"),
        title: isUnit ? "Custom variables" : "Variables",
        icon: "braces",
        count: rows.length === 0 ? undefined : { shown: shown.length, total: rows.length },
        toolbar: rows.length === 0 ? [] : [FilterBar(h, rows, model.search, model.filter)],
        actions: [
          Button(h, {
            disabled: !mayWrite.allowed || retainedQueryValue(read) === null,
            onPress: UnitVariablesMessage.PickedAction({ step: "add", key: "", revision: null }),
            children: [Icon(h, "plus"), "Add variable"],
          }),
        ],
        children: [
          lostInherited === null ? null : InheritedFailed(h, lostInherited),
          ...UnitSectionRead(h, read, {
            what: "the variables",
            onRetry: UnitVariablesMessage.ClickedRetry(),
            children: () => [
              rows.length === 0
                ? NoVariables(h, isUnit)
                : shown.length === 0
                  ? NoMatch(h)
                  : VariableTable(h, shown, {
                      sort: model.sort,
                      showSource: inherited.length > 0,
                      writes,
                      mayReveal: (from) =>
                        from.kind === owner.kind
                          ? right("secret.reveal").allowed
                          : projectRight("secret.reveal").allowed,
                    }),
            ],
          }),
          RightNote(h, mayWrite),
        ],
      }),
      builtins.length === 0 ? null : BuiltinGroup(h, builtins),
      VariableDialog(h, {
        key: "variable",
        props: {
          open: model.step === model.action,
          subject: {
            owner,
            action: model.action,
            key: model.key,
            own,
            inherited,
            definitions: recipe === null ? [] : recipeVariables(recipe),
            fixed,
            writes,
          },
          mayRestart: false,
        },
        onEmit: { Closed: ({ saved }) => UnitVariablesMessage.ClosedDialog({ saved }) },
      }),
      removed === undefined ? null : RemoveDialog(h, model, removed, isOverride),
    );
  },
});

const UnitVariablesLive = Layer.mergeAll(
  UnitContextLive,
  UnitRecipeApiLive,
  UnitVariablesApiLive,
).pipe(Layer.provide(UnitSectionsClient.layer));

export const UnitVariablesPanel = UnitVariablesPanelNoDeps.pipe(
  Component.provide(UnitVariablesLive),
);
