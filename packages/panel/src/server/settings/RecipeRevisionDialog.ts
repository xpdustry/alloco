import { Catalog, Ids } from "@alloco/contract";
import { AsyncResult } from "effect/reactivity";
import * as Record from "effect/Record";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { Command, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { ToastProvider } from "effect/ui/kit";

import { retainedQueryValue } from "../../api/retainedQueryValue.ts";
import { GetRecipeRevision, ListPorts, ListRecipeRevisions } from "../../api/sharedQueries.ts";
import { ListManagedFiles } from "../../files/unitManagedFilesApi.ts";
import { Button } from "../../ui/Button.ts";
import { Callout, ProblemBanner } from "../../ui/Callout.ts";
import { Disclosure } from "../../ui/Disclosure.ts";
import { Glide } from "../../ui/Glide.ts";
import { Icon, Spinner } from "../../ui/Icons.ts";
import { FormDialog } from "../../ui/makeFormDialog.ts";
import { failureNotice, notice } from "../../ui/notices.ts";
import { CodedProblem, codedProblemOf, problemOf } from "../../ui/problem.ts";
import { SelectField } from "../../ui/SelectField.ts";
import { diffLines } from "../../ui/textLineDiff.ts";
import { RecipeValueField } from "../../variables/unitVariableDraft.ts";
import { ListProjectVariables, ListUnitVariables } from "../../variables/unitVariablesApi.ts";
import {
  askedProblem,
  askedStart,
  type AskedValue,
  movePlanOf,
  type MovingUnit,
} from "./recipeRevisionPlan.ts";
import { saveUnit, savedWords } from "./unitEditDialogs.ts";
import { pinnedRevisionArgs } from "./unitRecipeApi.ts";
import { recipeHint, recipeIn } from "./unitRecipeFacts.ts";
import { isSaved, SaveStep } from "./unitSectionsApi.ts";
import { UnitYamlDiff } from "./YamlDiff.ts";

const Values = Schema.Record(Schema.String, Schema.Redacted(Schema.String));

const MoveDraft = Schema.Struct({
  picked: Ids.RecipeRevisionId.pipe(Schema.NullOr),
  values: Values,
});
type MoveDraft = typeof MoveDraft.Type;

const EMPTY: MoveDraft = { picked: null, values: {} };

export const UnitRecipeRevisionMessage = UiSchema.TaggedEnum({
  Opened: {},
  Edited: { draft: MoveDraft },
  ToggledYaml: { open: Schema.Boolean },
  ClickedSave: {
    step: SaveStep,
    revisionId: Ids.RecipeRevisionId,
    values: Values,
  },
  Ignored: {},
  SucceededSave: { generation: Schema.Finite, done: Schema.String },
  FailedSave: { generation: Schema.Finite, problem: CodedProblem },
  ClickedClose: {},
});

export const UnitRecipeRevisionEvents = UiSchema.TaggedEnum({ Closed: {} });

const isRevisionId = Schema.is(Ids.RecipeRevisionId);

const targetOf = (
  revisions: ReadonlyArray<Catalog.RecipeRevisionSummary>,
  unit: Catalog.Unit,
  picked: Ids.RecipeRevisionId | null,
) =>
  revisions.find(({ id }) => id === picked) ??
  revisions.find(({ id }) => id !== unit.config?.pinnedRecipeRevisionId) ??
  null;

const isWithheld = (result: AsyncResult.AsyncResult<unknown, unknown>) => {
  if (!AsyncResult.isFailure(result)) return false;
  const { status } = problemOf(result.cause);
  return status === 403 || status === 404;
};

const valueOf = (ask: AskedValue, values: MoveDraft["values"]) =>
  values[ask.variable.key] ?? Redacted.make(askedStart(ask));

const askError = (ask: AskedValue, draft: MoveDraft, problem: CodedProblem | null) => {
  const { key } = ask.variable;
  const value = valueOf(ask, draft.values);
  const refusal = problem?.detail?.startsWith(`${key} `) === true ? problem.detail : null;
  return (
    refusal ?? (Redacted.value(value) === "" ? null : askedProblem(ask, Redacted.value(value)))
  );
};

const Lines = <M>(h: Html.H<M>, title: string, lines: ReadonlyArray<string>) =>
  lines.length === 0
    ? null
    : h.section
        .key(title)
        .class("flex min-w-0 flex-col gap-1.5")
        .children(
          h.h3.class("text-sm font-medium").children(title),
          h.ul
            .class("flex list-disc flex-col gap-1 pl-4 text-sm wrap-anywhere text-muted-foreground")
            .children(lines.map((line) => h.li.key(line).children(line))),
        );

type Read<A> = AsyncResult.AsyncResult<A, unknown>;

interface MoveReads {
  readonly own: Read<{ readonly variables: MovingUnit["own"] }>;
  readonly project: Read<{ readonly variables: NonNullable<MovingUnit["project"]> }>;
  readonly ports: Read<{ readonly ports: MovingUnit["ports"] }>;
  readonly files: Read<{ readonly files: MovingUnit["files"] }>;
}

const movingOf = (unit: Catalog.Unit, reads: MoveReads): MovingUnit | null => {
  const own = retainedQueryValue(reads.own)?.variables;
  const project = isWithheld(reads.project) ? null : retainedQueryValue(reads.project)?.variables;
  const ports = retainedQueryValue(reads.ports)?.ports;
  const files = retainedQueryValue(reads.files)?.files;
  return own === undefined || project === undefined || ports === undefined || files === undefined
    ? null
    : { unit, own, project, ports, files };
};

const readsOf = (
  reads: MoveReads & {
    readonly revisions: Read<unknown>;
    readonly current: Read<unknown>;
    readonly target: Read<unknown>;
  },
): ReadonlyArray<Read<unknown>> => [
  reads.revisions,
  reads.current,
  reads.target,
  reads.own,
  ...(isWithheld(reads.project) ? [] : [reads.project]),
  reads.ports,
  reads.files,
];

const revisionLabel = (number: number, newest: boolean, current: boolean) =>
  `Revision #${number}${newest ? " (newest)" : ""}${current ? " (current)" : ""}`;

export const UnitRecipeRevisionDialog = Html.component({
  name: "UnitRecipeRevisionDialog",
  props: Schema.Struct({
    open: Schema.Boolean,
    unit: Catalog.Unit,
    mayRestart: Schema.Boolean,
  }),
  model: Schema.Struct({
    generation: Schema.Finite,
    draft: MoveDraft,
    showsYaml: Schema.Boolean,
    saving: Schema.NullOr(SaveStep),
    problem: Schema.NullOr(CodedProblem),
    submitted: Schema.NullOr(Catalog.Unit),
  }),
  message: UnitRecipeRevisionMessage,
  events: UnitRecipeRevisionEvents,
  queries: {
    current: {
      query: GetRecipeRevision,
      args: ({ props, model }) =>
        props.open || model.generation > 0
          ? pinnedRevisionArgs(model.submitted ?? props.unit)
          : undefined,
    },
    revisions: {
      query: ListRecipeRevisions,
      args: ({ props, model }) =>
        !(props.open || model.generation > 0) || props.unit.recipeId === null
          ? undefined
          : { recipeId: props.unit.recipeId },
    },
    target: {
      query: GetRecipeRevision,
      args: ({ props, model, queries }) => {
        const revisions = retainedQueryValue(queries.revisions)?.items ?? [];
        const target = targetOf(revisions, model.submitted ?? props.unit, model.draft.picked);
        return !(props.open || model.generation > 0) || target === null
          ? undefined
          : { params: { recipeId: target.recipeId, revisionId: target.id } };
      },
      dropPrevious: true,
    },
    own: {
      query: ListUnitVariables,
      args: ({ props, model }) =>
        props.open || model.generation > 0 ? { params: { unitId: props.unit.id } } : undefined,
    },
    project: {
      query: ListProjectVariables,
      args: ({ props, model }) =>
        props.open || model.generation > 0
          ? { params: { projectId: props.unit.projectId } }
          : undefined,
    },
    ports: {
      query: ListPorts,
      args: ({ props, model }) =>
        props.open || model.generation > 0 ? { params: { unitId: props.unit.id } } : undefined,
    },
    files: {
      query: ListManagedFiles,
      args: ({ props, model }) =>
        props.open || model.generation > 0 ? { params: { unitId: props.unit.id } } : undefined,
    },
  },
}).make({
  init: () => ({
    generation: 0,
    draft: EMPTY,
    showsYaml: false,
    saving: null,
    problem: null,
    submitted: null,
  }),
  onPropsChange: (props, previous) =>
    props.open && !previous.open ? UnitRecipeRevisionMessage.Opened() : undefined,
  update: {
    Opened: ($) =>
      $.set({
        generation: $.model.generation + 1,
        draft: EMPTY,
        showsYaml: false,
        saving: null,
        problem: null,
        submitted: null,
      }),
    Edited: ($, { draft }) =>
      $.model.submitted === null ? $.evolve({ draft, problem: null }) : $.model,
    ToggledYaml: ($, { open }) => $.evolve({ showsYaml: open }),
    ClickedSave: ($, { step, revisionId, values }) => {
      const { draft, generation, submitted } = $.model;
      const { unit } = $.props;
      if (submitted !== null) return $.model;
      const patch = {
        recipeRevisionId: revisionId,
        ...(Record.isEmptyRecord(values) ? {} : { values }),
      };
      return $.evolve({
        draft: { ...draft, picked: revisionId },
        saving: step,
        problem: null,
        submitted: unit,
      }).run(
        saveUnit(unit, patch, step).pipe(
          Command.match({
            onSuccess: () =>
              UnitRecipeRevisionMessage.SucceededSave({ generation, done: savedWords(unit, step) }),
            onFailure: (error) =>
              UnitRecipeRevisionMessage.FailedSave({ generation, problem: codedProblemOf(error) }),
          }),
        ),
      );
    },
    Ignored: ($) => $.model,
    SucceededSave: ($, { generation, done }) =>
      generation === $.model.generation
        ? $.evolve({ saving: null, draft: { ...$.model.draft, values: {} } })
            .send(ToastProvider, notice("success", done))
            .emit(UnitRecipeRevisionEvents.Closed())
        : $.send(ToastProvider, notice("success", done)),
    FailedSave: ($, { generation, problem }) => {
      const failed = isSaved(problem)
        ? failureNotice(problem.title, problemOf(problem))
        : failureNotice(`Could not save ${$.props.unit.name}`, problemOf(problem));
      if (generation !== $.model.generation) return $.send(ToastProvider, failed);
      return isSaved(problem)
        ? $.evolve({ saving: null, draft: { ...$.model.draft, values: {} } })
            .send(ToastProvider, failed)
            .emit(UnitRecipeRevisionEvents.Closed())
        : $.evolve({ saving: null, submitted: null, problem });
    },
    ClickedClose: ($) => $.emit(UnitRecipeRevisionEvents.Closed()),
  },
  view: (h, model) => {
    const { draft, problem, saving, submitted } = model;
    const { queries } = h;
    const unit = submitted ?? h.props.unit;
    const pinned = unit.config?.pinnedRecipeRevisionId ?? null;
    const list = retainedQueryValue(queries.revisions)?.items;
    const target = targetOf(list ?? [], unit, draft.picked);
    const current = retainedQueryValue(queries.current)?.revision;
    const next = retainedQueryValue(queries.target)?.revision;
    const moving = movingOf(unit, queries);
    const from = current === undefined ? null : recipeIn(current.yaml);
    const to = next === undefined ? null : recipeIn(next.yaml);
    const isRead = current !== undefined && next !== undefined && moving !== null;
    const plan =
      from === null || to === null || moving === null ? null : movePlanOf(from, to, moving);
    const failed = readsOf(queries).find(AsyncResult.isFailure);
    const asks = plan?.asks ?? [];
    const isBlamed = asks.some((ask) => askError(ask, draft, problem) !== null);
    const unmet = asks.some(
      (ask) => askedProblem(ask, Redacted.value(valueOf(ask, draft.values))) !== null,
    );
    const values = Object.fromEntries(
      asks.flatMap((ask) => {
        const value = valueOf(ask, draft.values);
        return Redacted.value(value) === "" ? [] : [[ask.variable.key, value]];
      }),
    );
    const isReady =
      (submitted === null || saving !== null) &&
      isRead &&
      target !== null &&
      !unmet &&
      (plan === null || plan.blockers.length === 0);
    const save = (step: SaveStep) =>
      target === null || !isReady
        ? UnitRecipeRevisionMessage.Ignored()
        : UnitRecipeRevisionMessage.ClickedSave({ step, revisionId: target.id, values });
    const diff = isRead ? diffLines(current.yaml, next.yaml) : [];
    const count = (kind: "added" | "removed") => diff.filter((line) => line.kind === kind).length;
    return FormDialog(h, {
      key: "revision-dialog",
      open: h.props.open,
      title: "Switch recipe revision",
      description: "Nothing restarts when you save. The next restart uses the new revision.",
      saving: saving !== null,
      ready: isReady && saving !== "restart",
      submitLabel: target === null ? "Switch" : `Switch to #${target.number}`,
      problem: isBlamed ? null : problem,
      onSubmit: save("save"),
      onClose: UnitRecipeRevisionMessage.ClickedClose(),
      actions: h.props.mayRestart
        ? [
            Button(h, {
              variant: "outline",
              loading: saving === "restart",
              disabled: !isReady || saving === "save",
              onPress: save("restart"),
              children: [Icon(h, "restart"), "Switch & restart"],
            }),
          ]
        : [],
      body: (dialog) => [
        list === undefined
          ? null
          : SelectField(h, {
              key: "revision",
              props: {
                labelLook: "plain",
                label: "Revision",
                value: target?.id ?? "",
                placeholder: "This recipe does not have another revision",
                options: list.map(({ id, number }, index) => ({
                  value: id,
                  label: revisionLabel(number, index === 0, id === pinned),
                  disabled: id === pinned,
                })),
                disabled: saving !== null,
              },
              onEmit: {
                Picked: ({ value: picked }) =>
                  UnitRecipeRevisionMessage.Edited({
                    draft: isRevisionId(picked) ? { ...draft, picked } : draft,
                  }),
              },
            }),
        failed === undefined
          ? !isRead && (list === undefined || target !== null)
            ? h.div.class("grid place-items-center p-6 text-muted-foreground").children(Spinner(h))
            : null
          : ProblemBanner(h, {
              title: "Could not read what the switch needs",
              error: failed.cause,
              retry: {
                pending: failed.waiting,
              },
            }),
        isRead && plan === null
          ? Callout(h, {
              tone: "warning",
              title: "Could not compare these revisions",
              children: [
                h.p(
                  "The panel cannot read the YAML of one of them. Alloco still checks the switch when you save.",
                ),
              ],
            })
          : null,
        plan === null || plan.blockers.length === 0
          ? null
          : Callout(h, {
              tone: "warning",
              title: "Change these settings first",
              children: plan.blockers.map((line) => h.p.key(line).children(line)),
            }),
        asks.length === 0
          ? null
          : h.section
              .class("flex min-w-0 flex-col gap-3")
              .attr("aria-label", "Values this revision needs")
              .children(
                h.h3.class("text-sm font-medium").children("Values this revision needs"),
                Glide(h, {
                  content: h.div.class("grid gap-4"),
                  children: asks.map((ask, index) => {
                    const { key } = ask.variable;
                    return RecipeValueField(h, {
                      key: `value-${key}`,
                      label: key,
                      definition: ask.variable,
                      isSecret: ask.variable.secret,
                      value: valueOf(ask, draft.values),
                      hint: [
                        ...(ask.problem === null
                          ? []
                          : [`This revision refuses the current value. ${ask.problem}`]),
                        ...(ask.isOptional ? ["Leave this empty if the project sets it."] : []),
                        recipeHint(ask.variable),
                      ].join(" "),
                      error: askError(ask, draft, problem),
                      disabled: saving !== null,
                      focus: index === 0 ? dialog : null,
                      onUpdate: (nextValue) =>
                        UnitRecipeRevisionMessage.Edited({
                          draft: { ...draft, values: { ...draft.values, [key]: nextValue } },
                        }),
                    });
                  }),
                }),
              ),
        Lines(h, "Variables", plan?.variables ?? []),
        Lines(h, "What changes", plan?.changes ?? []),
        isRead
          ? h.div.class("min-w-0 overflow-hidden rounded-lg border").children(
              Disclosure(h, {
                key: "yaml",
                open: model.showsYaml,
                onToggle: (open) => UnitRecipeRevisionMessage.ToggledYaml({ open }),
                summary: [`YAML changes: ${count("added")} added, ${count("removed")} removed`],
                children: [UnitYamlDiff(h, diff)],
              }),
            )
          : null,
      ],
    });
  },
});
