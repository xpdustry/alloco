import { Access, Bytes, Ids, Runtime } from "@alloco/contract";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import { Command, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { ToastProvider } from "effect/ui/kit";

import { type Gate, gateOf } from "../account/shared/accessGates.ts";
import { BudgetDraft, budgetOf, draftOf } from "../account/shared/budgetDraft.ts";
import { BudgetFields } from "../account/shared/BudgetFields.ts";
import { FormDialog } from "../account/shared/FormDialog.ts";
import { thenRefetched } from "../account/shared/settingsForm.ts";
import { CheckAccess } from "../api/sharedQueries.ts";
import { Button, PlainButton } from "../ui/Button.ts";
import { Callout } from "../ui/Callout.ts";
import { cn } from "../ui/cn.ts";
import { FoldPanel } from "../ui/Fold.ts";
import { follow, type Held, heldOf, openProblem } from "../ui/formDraft.ts";
import { CheckboxControl } from "../ui/FormRows.ts";
import { Icon } from "../ui/Icons.ts";
import { notice } from "../ui/notices.ts";
import {
  headroomWords,
  Holder,
  isOver,
  type Shortfall,
  shortfallOf,
  suggestedStops,
} from "./budgetStops.ts";
import { amountWithUnit } from "./budgetUsage.ts";
import { BudgetNotSaved, FitBudget } from "./orgCommands.ts";

const seed = ({ budget }: Access.Organisation) => draftOf(budget);

const currentOf = (
  {
    form,
    saving,
  }: { readonly form: Held<Access.Organisation, BudgetDraft>; readonly saving: boolean },
  latest: Access.Organisation,
) =>
  saving
    ? form
    : follow(form, latest, {
        name: latest.name,
        seed,
        words: { cpuMillis: "CPU", memoryMiB: "memory", diskMiB: "disk" },
      });

const BudgetDialogMessage = UiSchema.TaggedEnum({
  Opened: {},
  ChangedDraft: { draft: BudgetDraft },
  ToggledStop: { unitId: Ids.UnitId },
  ClickedSuggest: { stops: Schema.Array(Ids.UnitId) },
  ToggledList: {},
  Submitted: { budget: Schema.NullOr(Access.Budget), stop: Schema.Array(Ids.UnitId) },
  SucceededSave: {},
  FailedSave: { problem: BudgetNotSaved },
  ClickedClose: {},
});
const Message = BudgetDialogMessage;
type Message = typeof Message.Type;

const BudgetDialogEvents = UiSchema.TaggedEnum({ Closed: {} });

const stopCheck = (unitId: Ids.UnitId) =>
  ({ action: "power.stop", targets: { unit: unitId } }) as const satisfies Access.Check;

const adviceOf = (
  shortfall: Shortfall,
  picked: number,
  stoppable: boolean,
  failed: ReadonlyArray<Holder>,
) => {
  const [one] = failed;
  if (one !== undefined)
    return failed.length === 1
      ? `${one.name} did not stop, so the budget is not saved.`
      : `${failed.length} servers did not stop, so the budget is not saved.`;
  if (!isOver(shortfall))
    return picked === 0 ? "Running servers fit this budget." : "Fits once the picked servers stop.";
  return stoppable
    ? "No server can start until usage fits. Pick servers to stop."
    : "No server can start until usage fits. Active operations hold the rest.";
};

const HolderRow = (
  h: Html.H<Message>,
  options: {
    readonly holder: Holder;
    readonly gate: Gate;
    readonly picked: boolean;
    readonly failure: string | null;
    readonly disabled: boolean;
  },
) => {
  const { holder, gate, picked, failure, disabled } = options;
  const { id, name, project } = holder;
  const why = gate.reason === null ? null : h.id(`why-${id}`);
  return h.li
    .key(id)
    .class("flex min-h-11 items-center gap-3 px-3 py-2")
    .children(
      CheckboxControl(h, {
        key: id,
        label: Str.isEmpty(project) ? name : `${name} in ${project}`,
        checked: picked,
        disabled: disabled || !gate.allowed,
        describedBy: why ?? undefined,
        onToggle: () => Message.ToggledStop({ unitId: id }),
      }),
      h.span.class("flex min-w-0 flex-1 flex-col").children(
        h.span
          .class("flex min-w-0 items-baseline gap-2")
          .attr("aria-hidden", "true")
          .children(
            h.span.class("truncate text-sm font-medium").children(name),
            h.span.class("truncate text-xs text-muted-foreground").children(project),
          ),
        why === null
          ? null
          : h.span
              .class("text-xs text-muted-foreground")
              .id(why)
              .children(gate.reason ?? ""),
        failure === null
          ? null
          : h.span
              .class("text-xs text-destructive-foreground")
              .children(`Failed to stop: ${failure}`),
      ),
      h.span
        .class("shrink-0 text-right font-mono text-xs text-muted-foreground tabular-nums")
        .children(
          `${amountWithUnit("cpu", holder.cpuMillis / 1000)}, ${amountWithUnit("memory", holder.memoryMiB * Bytes.MiB)}`,
        ),
    );
};

export const BudgetDialog = Html.component({
  name: "BudgetDialog",
  props: Schema.Struct({
    open: Schema.Boolean,
    organisation: Access.Organisation,
    held: Schema.NullOr(Runtime.OrganisationUsage.fields.held),
    holders: Schema.Array(Holder),
  }),
  model: Schema.Struct({
    form: heldOf(Access.Organisation, BudgetDraft),
    picked: Schema.Array(Ids.UnitId),
    listed: Schema.Boolean,
    saving: Schema.Boolean,
    problem: Schema.NullOr(BudgetNotSaved),
  }),
  message: Message,
  events: BudgetDialogEvents,
  queries: {
    gates: {
      query: CheckAccess,
      args: ({ props: { open, holders } }) =>
        open && holders.length > 0 ? { checks: holders.map(({ id }) => stopCheck(id)) } : undefined,
    },
  },
}).make({
  init: ({ props: { organisation } }) => ({
    form: { base: organisation, draft: seed(organisation), notice: null },
    picked: [],
    listed: false,
    saving: false,
    problem: null,
  }),
  onPropsChange: ({ open }, previous) => (open && !previous.open ? Message.Opened() : undefined),
  update: {
    Opened: ($) =>
      $.set({
        form: { base: $.props.organisation, draft: seed($.props.organisation), notice: null },
        picked: [],
        listed: false,
        saving: false,
        problem: null,
      }),
    ChangedDraft: ($, { draft }) =>
      $.model.saving
        ? $.model
        : $.evolve({ form: { ...currentOf($.model, $.props.organisation), draft } }),
    ToggledStop: ($, { unitId }) =>
      $.evolve({
        picked: (picked) =>
          picked.includes(unitId) ? picked.filter((each) => each !== unitId) : [...picked, unitId],
      }),
    ClickedSuggest: ($, { stops }) => $.evolve({ picked: stops }),
    ToggledList: ($) => $.evolve({ listed: (listed) => !listed }),
    Submitted: ($, { budget, stop }) => {
      if ($.model.saving || budget === null) return $.model;
      const form = currentOf($.model, $.props.organisation);
      const { base } = form;
      return $.evolve({ form: { ...form, notice: null }, saving: true, problem: null }).run(
        FitBudget.make({ orgId: base.id, revision: base.revision, budget, stop }).pipe(
          thenRefetched,
          Command.match({
            onSuccess: () => Message.SucceededSave(),
            onFailure: (problem) => Message.FailedSave({ problem }),
          }),
        ),
      );
    },
    SucceededSave: ($) =>
      $.evolve({ saving: false })
        .send(ToastProvider, notice("success", "Budget saved"))
        .emit(BudgetDialogEvents.Closed()),
    FailedSave: ($, { problem }) => {
      const failed = problem.failedStops.map(({ unitId }) => unitId);
      return $.evolve({
        saving: false,
        problem,
        listed: (listed) => listed || failed.length > 0,
        picked: (picked) =>
          failed.length > 0 ? picked.filter((unitId) => failed.includes(unitId)) : picked,
      });
    },
    ClickedClose: ($) => $.emit(BudgetDialogEvents.Closed()),
  },
  view: (h, model) => {
    const { picked, listed, saving } = model;
    const { open, organisation, held, holders } = h.props;
    const { base, draft, notice: said } = currentOf(model, organisation);
    const problem = openProblem(model.problem, model.form.base, base);
    const budget = budgetOf(draft, base.budget);
    const over = held !== null && budget !== null && isOver(shortfallOf(held, budget, []));
    const stopping = over ? holders.filter(({ id }) => picked.includes(id)) : [];
    const shortfall = held === null || budget === null ? null : shortfallOf(held, budget, stopping);
    const short = shortfall !== null && isOver(shortfall);
    const failures = new Map(problem?.failedStops.map(({ unitId, reason }) => [unitId, reason]));
    const failed = over ? holders.filter(({ id }) => picked.includes(id) && failures.has(id)) : [];
    const gateFor = (id: Ids.UnitId) => gateOf(h.queries.gates, stopCheck(id));
    const foldable = listed || (over && holders.length > 0);
    const words = shortfall === null ? "" : headroomWords(shortfall);
    const advice =
      shortfall === null ? "" : adviceOf(shortfall, stopping.length, holders.length > 0, failed);
    const list = h.id("servers");
    return FormDialog(h, {
      key: "budget",
      open,
      title: "Edit budget",
      description: "Stopping servers frees CPU and memory. Volumes still count toward disk usage.",
      submitLabel:
        stopping.length === 0
          ? "Save budget"
          : `Stop ${stopping.length} ${stopping.length === 1 ? "server" : "servers"} & save`,
      saving,
      ready: budget !== null,
      problem,
      on: {
        submit: Message.Submitted({
          budget,
          stop: stopping.map(({ id }) => id),
        }),
        close: Message.ClickedClose(),
      },
      body: () => [
        said === null
          ? null
          : Callout(h, { tone: "warning", title: said.title, children: [h.p(said.detail)] }),
        BudgetFields(h, {
          key: "fields",
          props: { draft, disabled: saving },
          onEmit: { Changed: ({ draft: next }) => Message.ChangedDraft({ draft: next }) },
        }),
        h.div
          .class(
            "rounded-md border motion-safe:transition-colors",
            short || failed.length > 0
              ? "border-warning-border bg-warning-surface"
              : "border-border bg-muted/40",
          )
          .attrs({ role: "group", "aria-label": "Usage against the new budget" })
          .children(
            h.p
              .class("sr-only")
              .attr("role", "status")
              .children(failed.length === 0 ? words : advice),
            // oxlint-disable-next-line alloco/panel-surface -- FoldPanel animates the list; the button is off while there is nothing to list, which Disclosure does not support.
            PlainButton(h)
              .class("flex w-full items-start gap-2 rounded-md p-3 text-left focus-ring-inset")
              .disabled(!foldable)
              .attrs({
                "aria-expanded": listed ? "true" : "false",
                "aria-controls": list,
              })
              .on("click", Message.ToggledList())
              .children(
                Icon(
                  h,
                  short || failed.length > 0 ? "alert" : "check",
                  cn(
                    "mt-0.5",
                    short || failed.length > 0
                      ? "text-warning-foreground"
                      : "text-muted-foreground",
                    Str.isEmpty(words) && "invisible",
                  ),
                ),
                h.span
                  .class("min-w-0 flex-1")
                  .children(
                    h.span
                      .class("block min-h-5 text-sm leading-5 font-medium tabular-nums")
                      .children(words),
                    h.span
                      .class("block min-h-4 text-xs leading-4 text-muted-foreground phone:min-h-8")
                      .children(advice),
                  ),
                Icon(
                  h,
                  "chevronDown",
                  cn(
                    "mt-0.5 text-muted-foreground motion-safe:transition-transform",
                    listed && "rotate-180",
                    !foldable && "invisible",
                  ),
                ),
              ),
            FoldPanel(h, {
              key: "servers",
              id: list,
              open: listed,
              children: [
                h.div.class("flex flex-col gap-2 px-3 pb-3", !over && "opacity-50").children(
                  h.div.class("flex justify-end").children(
                    Button(h, {
                      size: "sm",
                      variant: "ghost",
                      disabled: !over || saving || held === null || budget === null,
                      onPress: Message.ClickedSuggest({
                        stops:
                          held === null || budget === null
                            ? []
                            : suggestedStops(
                                held,
                                budget,
                                holders.filter(({ id }) => gateFor(id).allowed),
                              ),
                      }),
                      children: ["Pick the fewest"],
                    }),
                  ),
                  h.ul
                    .class(
                      "max-h-60 divide-y divide-border/60 overflow-y-auto rounded-md border border-border/60 bg-background",
                    )
                    .attr("aria-label", "Running servers")
                    .children(
                      [...failed, ...holders.filter((holder) => !failed.includes(holder))].map(
                        (holder) =>
                          HolderRow(h, {
                            holder,
                            gate: gateFor(holder.id),
                            picked: picked.includes(holder.id),
                            failure: failures.get(holder.id) ?? null,
                            disabled: !over || saving,
                          }),
                      ),
                    ),
                ),
              ],
            }),
          ),
      ],
    });
  },
});
