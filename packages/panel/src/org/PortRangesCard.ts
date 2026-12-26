import { Access, Ids } from "@alloco/contract";
import * as Equal from "effect/Equal";
import { AsyncResult } from "effect/reactivity";
import * as Schema from "effect/Schema";
import { Command, type Component, type Query, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { ToastProvider } from "effect/ui/kit";

import { ALLOWED, deniedBecause, gateOf } from "../account/shared/accessGates.ts";
import { thenRefetched, UnsavedForm } from "../account/shared/settingsForm.ts";
import { TitledGroup } from "../account/shared/TitledGroup.ts";
import { ListOrganisations, ListProjects, ListUnits } from "../api/queries.ts";
import { RetryReads } from "../api/refetch.ts";
import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import { CheckAccess, ListPorts } from "../api/sharedQueries.ts";
import { ProblemBanner } from "../ui/Callout.ts";
import { ConfirmDialog } from "../ui/ConfirmDialog.ts";
import { EmptyState } from "../ui/EmptyState.ts";
import { GatedButton } from "../ui/GatedButton.ts";
import { notice } from "../ui/notices.ts";
import { Problem, problemOf } from "../ui/problem.ts";
import { RemoveButton } from "../ui/RemoveButton.ts";
import { FormOrder, holdUnsaved, SaveUnsaved, SettleUnsaved } from "../ui/UnsavedForms.ts";
import { AddPortsDialog } from "./AddPortsDialog.ts";
import { ReleasePortRange, SetPortRanges } from "./orgCommands.ts";
import { focusOn, PortLanes, usedOfText } from "./PortLanes.ts";
import {
  draftChanged,
  draftRanges,
  laneOf,
  laneProblem,
  spanOf,
  strandedPorts,
} from "./portLayout.ts";
import { HATCH, PortMap } from "./PortMap.ts";
import { rangeLabel, rangesOf, rangeWords, sizeOf, usedIn } from "./portRanges.ts";

const LaneModel = Schema.Struct({ key: Schema.Int, start: Schema.String, size: Schema.String });
const ToldModel = Schema.Struct({ key: Schema.Int, up: Schema.Boolean });

const PortRangesMessage = UiSchema.TaggedEnum({
  ClickedAdd: {},
  ClosedAdd: {},
  ClickedRelease: { range: Access.PortRange },
  ConfirmedRelease: {},
  ClosedRelease: {},
  ClickedEdit: {},
  ClickedDone: {},
  ChangedLanes: { lanes: Schema.Array(LaneModel), added: Schema.NullOr(Schema.Int) },
  ToldLimit: { told: ToldModel },
  Submitted: {},
  Ordered: { order: FormOrder },
  Succeeded: { done: Schema.String },
  Failed: { problem: Problem },
  ClickedRetry: {},
});
const Message = PortRangesMessage;

const lanesOf = ({ portRanges }: Access.Organisation) =>
  portRanges.toSorted((a, b) => a.fromPort - b.fromPort).map(laneOf);

const checksOf = (org: Ids.OrgId) =>
  ({
    add: { action: "org.addPortRange", targets: { org } },
    edit: { action: "org.setPortRanges", targets: { org } },
    release: { action: "org.releasePortRange", targets: { org } },
  }) as const satisfies Record<string, Access.Check>;

const portsCheck = (unitId: Ids.UnitId) =>
  ({
    action: "network.read",
    targets: { scope: Access.unitScope(unitId) },
  }) as const satisfies Access.Check;

const NAME = "Public ports";
const settled = SettleUnsaved.make({ name: NAME }).pipe(Command.asNoop);

const Editing = Schema.Struct({
  base: Access.Organisation,
  lanes: Schema.Array(LaneModel),
  added: Schema.NullOr(Schema.Int),
  told: Schema.NullOr(ToldModel),
});

const neighboursOf = (
  organisation: Access.Organisation,
  organisations: Query.Result<typeof ListOrganisations>,
) =>
  (retainedQueryValue(organisations)?.organisations ?? [])
    .filter(({ id }) => id !== organisation.id)
    .flatMap(({ name, portRanges }) => portRanges.map((span) => ({ name, span })));

const publishedOf = (ports: Component.KeyedResults<typeof ListPorts>) =>
  ports.flatMap(({ result }) =>
    (retainedQueryValue(result)?.ports ?? []).flatMap(({ hostPort }) =>
      hostPort === null ? [] : [hostPort],
    ),
  );

const editOf = (
  editing: typeof Editing.Type | null,
  organisation: Access.Organisation,
  queries: {
    readonly organisations: Query.Result<typeof ListOrganisations>;
    readonly ports: Component.KeyedResults<typeof ListPorts>;
  },
) => {
  if (editing === null) return { dirty: false, moved: false, next: null };
  const { base, lanes } = editing;
  const dirty = draftChanged(lanes, base.portRanges);
  const neighbours = neighboursOf(organisation, queries.organisations);
  const used = publishedOf(queries.ports);
  const sound =
    lanes.every((_, index) => laneProblem(lanes, index, neighbours, used) === null) &&
    strandedPorts(lanes, used).length === 0;
  return {
    dirty,
    moved: !Equal.equals(base.revision, organisation.revision),
    next: dirty && sound ? draftRanges(lanes) : null,
  };
};

export const PortRangesCard = Html.component({
  name: "PortRangesCard",
  props: Schema.Struct({ organisation: Access.Organisation }),
  model: Schema.Struct({
    adding: Schema.Boolean,
    releasing: Schema.NullOr(Access.PortRange),
    editing: Schema.NullOr(Editing),
    saving: Schema.Boolean,
    problem: Schema.NullOr(Problem),
  }),
  message: Message,
  queries: {
    gates: {
      query: CheckAccess,
      args: ({ props }) => ({ checks: Object.values(checksOf(props.organisation.id)) }),
    },
    organisations: { query: ListOrganisations, args: () => ({}) },
    projects: {
      query: ListProjects,
      args: ({ props }) => ({ params: { orgId: props.organisation.id } }),
    },
    units: {
      queryMany: ListUnits,
      args: ({ queries }) =>
        (retainedQueryValue(queries.projects)?.projects ?? []).map(({ id }) => ({
          params: { projectId: id },
        })),
    },
    unitGates: {
      query: CheckAccess,
      args: ({ queries }) => {
        const checks = queries.units.flatMap(({ result }) =>
          (retainedQueryValue(result)?.units ?? []).map(({ id }) => portsCheck(id)),
        );
        return checks.length === 0 ? undefined : { checks };
      },
    },
    ports: {
      queryMany: ListPorts,
      args: ({ queries }) =>
        queries.units.flatMap(({ result }) =>
          (retainedQueryValue(result)?.units ?? [])
            .filter(({ id }) => gateOf(queries.unitGates, portsCheck(id)).allowed)
            .map(({ id }) => ({ params: { unitId: id } })),
        ),
    },
  },
}).make({
  init: () => ({ adding: false, releasing: null, editing: null, saving: false, problem: null }),
  update: {
    ClickedAdd: ($) => $.evolve({ adding: true }),
    ClosedAdd: ($) => $.evolve({ adding: false }),
    ClickedRelease: ($, { range }) => $.evolve({ releasing: range, problem: null }),
    ConfirmedRelease: ($) => {
      const { releasing, saving } = $.model;
      return releasing === null || saving
        ? $.model
        : $.evolve({ saving: true, problem: null }).run(
            ReleasePortRange.make({
              params: { orgId: $.props.organisation.id, rangeId: releasing.id },
            }).pipe(
              Command.match({
                onSuccess: () => Message.Succeeded({ done: `Released ${rangeWords(releasing)}` }),
                onFailure: (error) => Message.Failed({ problem: problemOf(error) }),
              }),
            ),
          );
    },
    ClosedRelease: ($) => $.evolve({ releasing: null, problem: null }),
    ClickedEdit: ($) => {
      const { organisation } = $.props;
      return $.evolve({
        editing: { base: organisation, lanes: lanesOf(organisation), added: null, told: null },
        problem: null,
      });
    },
    ClickedDone: ($) => $.evolve({ editing: null, problem: null }),
    ChangedLanes: ($, { lanes, added }) => {
      const { editing, saving } = $.model;
      if (saving || editing === null) return $.model;
      const changed = $.evolve({
        editing: { ...editing, lanes, added, told: null },
        problem: null,
      });
      const removed = lanes.length < editing.lanes.length;
      // A new range takes the focus itself.
      const stays = editing.lanes.some(({ key }) => key === added);
      return removed || stays ? changed.run(focusOn(added)) : changed;
    },
    ToldLimit: ($, { told }) =>
      $.evolve({ editing: (editing) => (editing === null ? null : { ...editing, told }) }),
    Submitted: ($) => {
      const { moved, next } = editOf($.model.editing, $.props.organisation, $.queries);
      return next === null || moved
        ? $.model
        : $.run(SaveUnsaved.make({ names: [NAME] }).pipe(Command.asNoop));
    },
    Ordered: ($, { order }) => {
      const { organisation } = $.props;
      const { editing } = $.model;
      if (editing === null) return $.run(settled);
      if (order === "discard")
        return $.evolve({
          editing: { base: organisation, lanes: lanesOf(organisation), added: null, told: null },
          saving: false,
          problem: null,
        });
      if (order === "freeze") return $.evolve({ saving: true });
      const { moved, next } = editOf(editing, organisation, $.queries);
      if (next === null || moved) return $.evolve({ saving: false }).run(settled);
      return $.evolve({ saving: true, problem: null }).run(
        SetPortRanges.make({
          params: { orgId: editing.base.id },
          payload: { ranges: next, revision: editing.base.revision },
        }).pipe(
          thenRefetched,
          Command.match({
            onSuccess: () => Message.Succeeded({ done: "Port ranges saved" }),
            onFailure: (error) => Message.Failed({ problem: problemOf(error) }),
          }),
        ),
      );
    },
    Succeeded: ($, { done }) =>
      $.set({
        adding: false,
        releasing: null,
        editing: null,
        saving: false,
        problem: null,
      })
        .send(ToastProvider, notice("success", done))
        .run(settled),
    Failed: ($, { problem }) => $.evolve({ saving: false, problem }).run(settled),
    ClickedRetry: ($) => $.run(RetryReads.make().pipe(Command.asNoop)),
  },
  subscriptions: ({ model, props, queries }) => {
    const { dirty, moved, next } = editOf(model.editing, props.organisation, queries);
    return holdUnsaved({
      name: NAME,
      dirty,
      blocked: next === null || moved,
      onOrder: (order) => Message.Ordered({ order }),
    });
  },
  view: (h, { adding, releasing, editing, saving, problem }) => {
    const { organisation } = h.props;
    const { gates, organisations, projects, units, unitGates, ports } = h.queries;
    const checks = checksOf(organisation.id);
    const edit = gateOf(gates, checks.edit);
    const release = gateOf(gates, checks.release);

    const servers = units.flatMap(({ result }) => retainedQueryValue(result)?.units ?? []);
    const used = publishedOf(ports);
    const reads: ReadonlyArray<AsyncResult.AsyncResult<unknown, unknown>> = [
      projects,
      ...[...units, ...ports].map(({ result }) => result),
      ...(servers.length === 0 ? [] : [unitGates]),
    ];
    const complete = reads.every((read) => retainedQueryValue(read) !== null);
    const failed = reads.find(
      (read) => AsyncResult.isFailure(read) && retainedQueryValue(read) === null,
    );

    const original = editing?.base.portRanges ?? organisation.portRanges;
    const lanes = editing?.lanes ?? null;
    const draft =
      lanes?.flatMap((lane) => {
        const span = spanOf(lane);
        return span === null ? [] : [span];
      }) ?? organisation.portRanges;
    const listed = retainedQueryValue(organisations)?.organisations ?? [];
    const others = listed.filter(({ id }) => id !== organisation.id);
    const neighbours = neighboursOf(organisation, organisations);
    const { ranges, total, used: usedTotal } = rangesOf(organisation.portRanges, used);

    const { dirty, moved } = editOf(editing, organisation, h.queries);

    return h.div.class("contents").children(
      TitledGroup(h, {
        id: h.id("ports"),
        icon: "plug",
        title: NAME,
        ...(ranges.length > 1
          ? {
              description: [
                h.span.class("tabular-nums").children(usedOfText(usedTotal, total, complete)),
              ],
            }
          : {}),
        actions: [
          editing === null
            ? GatedButton(h, {
                key: "add",
                props: {
                  label: "Add",
                  rest: "ports",
                  icon: "plus",
                  gate: gateOf(gates, checks.add),
                },
                onEmit: { Pressed: () => Message.ClickedAdd() },
              })
            : null,
          GatedButton(h, {
            key: "edit",
            props:
              editing === null
                ? { label: "Edit", rest: "ports", icon: "edit", gate: edit }
                : {
                    label: "Done",
                    gate:
                      dirty || saving
                        ? deniedBecause("Save or discard your changes first.")
                        : ALLOWED,
                  },
            onEmit: {
              Pressed: () => (editing === null ? Message.ClickedEdit() : Message.ClickedDone()),
            },
          }),
        ],
        children: [
          PortMap(h, {
            own: organisation.id,
            sets: [
              ...others.map(({ id, portRanges }) => ({ org: id, ranges: portRanges })),
              { org: organisation.id, ranges: draft },
            ],
            names: new Map([organisation, ...others].map(({ id, name }) => [id, name])),
            used,
            complete: edit.allowed,
          }),
          failed !== undefined && AsyncResult.isFailure(failed)
            ? h.div.class("flex flex-col gap-1.5 px-4 pb-3").children(
                ProblemBanner(h, {
                  title: "Could not load all server ports",
                  error: failed.cause,
                  raised: false,
                  retry: { onPress: Message.ClickedRetry(), pending: failed.waiting },
                }),
                h.p
                  .class("text-xs text-muted-foreground")
                  .children("Usage counts shown are minimum values until all servers load."),
              )
            : null,
          h.div
            .class("flex flex-col")
            .attrs({
              "data-slot": "port-ranges",
              "data-editing": `${editing !== null}`,
              "data-instant":
                editing === null ? undefined : "Moving it takes a slow phone too long.",
            })
            .children(
              editing === null
                ? ranges.length === 0
                  ? EmptyState(h, {
                      icon: "globe",
                      title: "No public port ranges",
                      description:
                        "Servers can still serve HTTP traffic through configured domains.",
                    })
                  : h.ul
                      .class("divide-y divide-border/60 border-t py-1")
                      .attr("aria-label", "Port ranges")
                      .children(
                        ranges.map((range, index) => {
                          const size = sizeOf(range);
                          const inUse = usedIn(range, used);
                          return h.li
                            .key(`range:${index}`)
                            .attr("data-range-key", `${index}`)
                            .class(
                              "grid grid-cols-range-phone items-center gap-x-2 px-4 py-2 text-xs sm:grid-cols-range sm:gap-x-4 sm:text-sm",
                            )
                            .children(
                              h.span
                                .class("flex items-center gap-2 font-mono")
                                .children(
                                  h.span
                                    .class("size-2 shrink-0 rounded-full bg-addr-port")
                                    .attr("aria-hidden", "true"),
                                  rangeLabel(range),
                                ),
                              h.span
                                .class(
                                  "relative hidden h-1.5 overflow-hidden rounded-full bg-muted/40 sm:block",
                                )
                                .style(HATCH)
                                .attr("aria-hidden", "true")
                                .children(
                                  h.span
                                    .class("absolute inset-y-0 left-0 rounded-full bg-addr-port")
                                    .style({ width: `${(inUse / size) * 100}%` }),
                                ),
                              h.span
                                .class(
                                  "text-right text-xs whitespace-nowrap text-muted-foreground tabular-nums",
                                )
                                .children(
                                  h.span
                                    .class("text-foreground")
                                    .children(`${complete ? "" : "≥ "}${inUse}`),
                                  ` of ${size} used`,
                                ),
                              h.span.class("justify-self-end").children(
                                RemoveButton(h, {
                                  key: `release:${range.id}`,
                                  label: `Release ${rangeWords(range)}`,
                                  gate: release,
                                  onPress: Message.ClickedRelease({ range }),
                                }),
                              ),
                            );
                        }),
                      )
                : UnsavedForm(h, {
                    name: NAME,
                    frozen: saving,
                    moved,
                    problem,
                    onSubmit: Message.Submitted(),
                    onRestart: Message.Ordered({ order: "discard" }),
                    children: [
                      PortLanes(h, {
                        lanes: editing.lanes,
                        original,
                        neighbours,
                        used,
                        disabled: false,
                        added: editing.added,
                        told: editing.told,
                        onTell: (told) => Message.ToldLimit({ told }),
                        onLanes: (changed, added) =>
                          Message.ChangedLanes({ lanes: changed, added }),
                      }),
                    ],
                  }),
            ),
        ],
      }),
      adding
        ? AddPortsDialog(h, {
            key: "add-ports",
            props: { orgId: organisation.id },
            onEmit: { Closed: () => Message.ClosedAdd() },
          })
        : null,
      ConfirmDialog(h, {
        key: "release",
        props: {
          open: releasing !== null,
          title: `Release ${releasing === null ? "these ports" : rangeWords(releasing)}?`,
          description:
            "Servers in this organisation will no longer be able to publish ports in this range. Release is blocked if any port is currently in use.",
          confirmLabel: "Release",
          pending: saving,
          problem,
        },
        onEmit: {
          Confirmed: () => Message.ConfirmedRelease(),
          Closed: () => Message.ClosedRelease(),
        },
      }),
    );
  },
});
