import { Access } from "@alloco/contract";
import { AsyncResult } from "effect/reactivity";
import * as Schema from "effect/Schema";
import { Command, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { gateOf } from "../account/shared/accessGates.ts";
import { ReadState } from "../account/shared/ReadState.ts";
import { TitledGroup } from "../account/shared/TitledGroup.ts";
import { ListProjects, ListUnits } from "../api/queries.ts";
import { RetryReads } from "../api/refetch.ts";
import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import {
  CheckAccess,
  GetOrganisationUsage,
  GetVolumeUsage,
  ListVolumes,
} from "../api/sharedQueries.ts";
import { paths } from "../navigation/routes.ts";
import { Badge } from "../ui/Badge.ts";
import { ProblemBanner } from "../ui/Callout.ts";
import { GatedButton } from "../ui/GatedButton.ts";
import { Spinner } from "../ui/Icons.ts";
import { Link } from "../ui/Link.ts";
import { inksOf, ResourceSection } from "./BudgetBar.ts";
import { BudgetDialog } from "./BudgetDialog.ts";
import { holdersOf } from "./budgetStops.ts";
import {
  amountWithUnit,
  figuresOf,
  type OperationHold,
  operationHoldsOf,
  resourceSummaryOf,
  RESOURCES,
  type Unread,
  unreadTitle,
} from "./budgetUsage.ts";

const BudgetCardMessage = UiSchema.TaggedEnum({
  ClickedEdit: {},
  ClosedEdit: {},
  ClickedRetry: {},
});
const Message = BudgetCardMessage;

const OperationHolds = <M>(h: Html.H<M>, holds: ReadonlyArray<OperationHold>) =>
  holds.length === 0
    ? null
    : h.div.class("flex flex-col gap-2 border-t border-border/60 pt-4").children(
        h.h3.class("text-xs font-medium text-muted-foreground").children("Held by operations"),
        h.ul
          .class("flex flex-col gap-1.5")
          .attr("aria-label", "Held by operations")
          .children(
            holds.map(({ key, unitId, unitName, running, reason, cpuCores, memoryBytes }) =>
              h.li
                .key(key)
                .class(
                  "flex flex-wrap items-center justify-between gap-x-4 gap-y-1 rounded-md border border-border/60 bg-muted/20 px-3 py-2 text-xs",
                )
                .children(
                  h.div.class("flex min-w-0 flex-wrap items-center gap-2").children(
                    Badge(h, { variant: "info" }).children(running ? "Running" : "Held"),
                    unitId === null
                      ? h.span.class("font-medium").children("Operation")
                      : Link(h, paths.server(unitId))
                          .class(
                            "touch-target relative rounded-sm font-medium focus-ring hover:underline",
                          )
                          .children(unitName ?? unitId),
                    h.span.class("text-muted-foreground").children(reason),
                  ),
                  h.span
                    .class("font-mono text-muted-foreground tabular-nums")
                    .children(
                      `${amountWithUnit("cpu", cpuCores)}, ${amountWithUnit("memory", memoryBytes)}`,
                    ),
                ),
            ),
          ),
      );

const setBudgetCheck = ({ id }: Access.Organisation) =>
  ({ action: "org.setBudget", targets: { org: id } }) as const satisfies Access.Check;

export const BudgetCard = Html.component({
  name: "BudgetCard",
  props: Schema.Struct({ organisation: Access.Organisation }),
  model: Schema.Struct({ editing: Schema.Boolean }),
  message: Message,
  queries: {
    usage: {
      query: GetOrganisationUsage,
      args: ({ props }) => ({ params: { orgId: props.organisation.id } }),
    },
    gates: {
      query: CheckAccess,
      args: ({ props }) => ({ checks: [setBudgetCheck(props.organisation)] }),
    },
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
    volumes: {
      queryMany: ListVolumes,
      args: ({ queries }) =>
        (retainedQueryValue(queries.projects)?.projects ?? []).map(({ id }) => ({
          params: { projectId: id },
        })),
    },
    volumeUsages: {
      queryMany: GetVolumeUsage,
      args: ({ queries }) =>
        queries.volumes.flatMap(({ result }) =>
          (retainedQueryValue(result)?.volumes ?? []).map(({ id }) => ({
            params: { volumeId: id },
          })),
        ),
    },
  },
}).make({
  init: () => ({ editing: false }),
  update: {
    ClickedEdit: ($) => $.evolve({ editing: true }),
    ClosedEdit: ($) => $.evolve({ editing: false }),
    ClickedRetry: ($) => $.run(RetryReads.make().pipe(Command.asNoop)),
  },
  view: (h, { editing }) => {
    const { organisation } = h.props;
    const { usage: usageRead, gates, projects, units, volumes, volumeUsages } = h.queries;
    const usage = retainedQueryValue(usageRead)?.usage ?? null;
    const listed = retainedQueryValue(projects)?.projects ?? null;
    const used = new Map(
      volumeUsages.map(({ args, result }) => [
        args.params.volumeId,
        retainedQueryValue(result)?.usage.bytesUsed,
      ]),
    );
    const rows = (listed ?? []).map((project) => {
      const unitsRead = units.find(({ args }) => args.params.projectId === project.id)?.result;
      const volumesRead = volumes.find(({ args }) => args.params.projectId === project.id)?.result;
      const servers =
        unitsRead === undefined ? null : (retainedQueryValue(unitsRead)?.units ?? null);
      const disks =
        volumesRead === undefined ? null : (retainedQueryValue(volumesRead)?.volumes ?? null);
      return { project, servers, disks, unitsRead, volumesRead };
    });
    const parts = rows.map(({ project, servers, disks }) => ({
      id: project.id,
      label: project.name,
      figures: figuresOf(
        servers,
        disks?.map(({ id, capBytes }) => ({ capBytes, usedBytes: used.get(id) })) ?? null,
        usage?.holds ?? [],
      ),
    }));
    const named = new Map(
      rows.flatMap(({ project, servers }) =>
        (servers ?? []).map(({ id, name }) => [id, { name, project: project.name }] as const),
      ),
    );
    const failing = (read: AsyncResult.AsyncResult<unknown, unknown> | undefined) =>
      read !== undefined && AsyncResult.isFailure(read) && retainedQueryValue(read) === null;
    const gaps: ReadonlyArray<Unread> = [
      ...(failing(projects) ? [{ kind: "projects" as const, owner: "" }] : []),
      ...rows.flatMap(({ project, unitsRead, volumesRead }) => [
        ...(failing(unitsRead) ? [{ kind: "servers" as const, owner: project.name }] : []),
        ...(failing(volumesRead) ? [{ kind: "volumes" as const, owner: project.name }] : []),
      ]),
      ...rows.flatMap(({ disks }) =>
        (disks ?? [])
          .filter(({ id }) =>
            failing(volumeUsages.find(({ args }) => args.params.volumeId === id)?.result),
          )
          .map(({ name }) => ({ kind: "usage" as const, owner: name })),
      ),
    ];
    const reads: ReadonlyArray<AsyncResult.AsyncResult<unknown, unknown>> = [
      projects,
      ...[...units, ...volumes, ...volumeUsages].map(({ result }) => result),
    ];
    const settled = reads.every((read) => !AsyncResult.isInitial(read));
    const firstFailed = reads.find(failing);
    const inkOf = inksOf(parts.map(({ id }) => id));
    return h.div.class("contents").children(
      TitledGroup(h, {
        id: h.id("budget"),
        icon: "gauge",
        title: "Resource budget",
        actions: [
          GatedButton(h, {
            key: "edit",
            props: {
              label: "Edit budget",
              icon: "edit",
              gate: gateOf(gates, setBudgetCheck(organisation)),
            },
            onEmit: { Pressed: () => Message.ClickedEdit() },
          }),
        ],
        children: [
          h.div.class("flex flex-col gap-5 p-4").children(
            ReadState(h, {
              result: usageRead,
              what: "the organisation’s usage",
              onRetry: Message.ClickedRetry(),
              children: ({ usage: totals }) =>
                settled
                  ? [
                      firstFailed !== undefined && AsyncResult.isFailure(firstFailed)
                        ? ProblemBanner(h, {
                            title: unreadTitle(gaps),
                            error: firstFailed.cause,
                            raised: false,
                            retry: {
                              onPress: Message.ClickedRetry(),
                              pending: firstFailed.waiting,
                            },
                          })
                        : null,
                      firstFailed === undefined
                        ? null
                        : h.p
                            .class("text-xs text-muted-foreground")
                            .children(
                              "Reserved and free totals come from the node. Allocated limits and live usage omit unreadable resources.",
                            ),
                      h.div.class("contents").children(
                        RESOURCES.map((resource) =>
                          ResourceSection(h, {
                            orgId: organisation.id,
                            resource,
                            inkOf,
                            summary: resourceSummaryOf(resource, totals, parts, listed !== null),
                          }),
                        ),
                      ),
                      OperationHolds(
                        h,
                        operationHoldsOf(
                          totals.holds,
                          new Map([...named].map(([id, { name }]) => [id, name])),
                        ),
                      ),
                    ]
                  : [
                      h.div
                        .class("grid place-items-center p-6")
                        .attr("data-awaited", "")
                        .children(Spinner(h, "text-muted-foreground")),
                    ],
            }),
          ),
        ],
      }),
      BudgetDialog(h, {
        key: "edit",
        props: {
          open: editing,
          organisation,
          held: usage?.held ?? null,
          holders: usage === null ? [] : holdersOf(usage.holds, named),
        },
        onEmit: { Closed: () => Message.ClosedEdit() },
      }),
    );
  },
});
