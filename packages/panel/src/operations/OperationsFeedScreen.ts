import { Events, Ids, Runtime } from "@alloco/contract";
import * as Schema from "effect/Schema";
import { Command, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { RetryReads } from "../api/refetch.ts";
import { Badge } from "../ui/Badge.ts";
import { PlainButton } from "../ui/Button.ts";
import { Card } from "../ui/Card.ts";
import { cn } from "../ui/cn.ts";
import { EmptyState } from "../ui/EmptyState.ts";
import { Fold } from "../ui/Fold.ts";
import { Icon } from "../ui/Icons.ts";
import { NoMatch } from "../ui/NoMatch.ts";
import { Page } from "../ui/Page.ts";
import { Moment } from "../ui/RelativeTime.ts";
import { Viewport } from "../ui/Viewport.ts";
import { ChoiceField } from "./ChoiceField.ts";
import { OperationDetail } from "./OperationDetail.ts";
import { ListOperations } from "./operationsApi.ts";
import { actorLabel, humanize, OPERATION_STATES, stepsDone } from "./operationWording.ts";
import { PagedList } from "./PagedList.ts";
import { placeName, placeQueries, placesOf } from "./placeChoices.ts";
import { PlaceField } from "./PlaceField.ts";

const StateChoice = Schema.Literals(["all", ...Events.OperationState.literals]);

const STATE_CHOICES = [
  { value: "all", label: "All operations" },
  { value: "running", label: "Running" },
  { value: "needs_attention", label: "Needs attention" },
  { value: "done", label: "Done" },
  { value: "failed", label: "Failed" },
  { value: "cancelled", label: "Cancelled" },
] as const;

const OperationsFeedMessage = UiSchema.TaggedEnum({
  PickedState: { state: StateChoice },
  PickedPlace: { place: Schema.NullOr(Runtime.Place) },
  ToggledOperation: { id: Ids.OperationId, open: Schema.Boolean },
  ClickedClear: {},
  ClickedLoadMore: {},
  ClickedRetry: {},
});
type OperationsFeedMessage = typeof OperationsFeedMessage.Type;

type H = Html.H<OperationsFeedMessage>;

const OperationRow = (h: H, operation: Runtime.Operation, open: boolean, place: string | null) => {
  const { label, variant } = OPERATION_STATES[operation.state];
  return Fold(h, {
    key: operation.id,
    open,
    onToggle: (next) => OperationsFeedMessage.ToggledOperation({ id: operation.id, open: next }),
    root: h.li.class("border-b border-border last:border-b-0"),
    head: (trigger) => [
      trigger(
        PlainButton(h).class(
          "flex w-full items-center gap-3 px-4 py-2.5 text-left focus-ring-inset transition-colors hover:bg-accent/40",
        ),
      ).children(
        Icon(
          h,
          "chevronRight",
          cn(
            "text-muted-foreground duration-200 ease-panel motion-safe:transition-transform",
            open && "rotate-90",
          ),
        ),
        h.span
          .class("min-w-0 flex-1")
          .children(
            h.span.class("block truncate text-sm font-medium").children(humanize(operation.kind)),
            h.span
              .class("block text-xs text-muted-foreground tabular-nums")
              .children(
                place === null ? null : `${place}, `,
                `${place === null ? "By" : "by"} ${actorLabel(operation.actor)}, `,
                Moment(h, { key: "at", props: { at: operation.createdAt } }),
                `, ${stepsDone(operation)}`,
              ),
          ),
        Badge(h, { variant }).children(label),
      ),
    ],
    children: [
      h.div
        .class("border-t border-border/60 bg-background/40 px-4 py-3 pl-11")
        .children(OperationDetail(h, { key: "detail", props: { operationId: operation.id } })),
    ],
  });
};

export const OperationsFeed = Html.component({
  name: "OperationsFeed",
  props: Schema.Struct({ scope: Schema.NullOr(Runtime.Place) }),
  model: Schema.Struct({
    state: StateChoice,
    place: Schema.NullOr(Runtime.Place),
    opened: Schema.NullOr(Ids.OperationId),
  }),
  message: OperationsFeedMessage,
  queries: {
    ...placeQueries,
    operations: {
      query: ListOperations,
      args: ({ props, model }) => ({
        scope: model.place ?? props.scope,
        state: model.state === "all" ? null : model.state,
      }),
    },
  },
}).make({
  init: () => ({ state: "all" as const, place: null, opened: null }),
  update: {
    PickedState: ($, { state }) => $.evolve({ state }),
    PickedPlace: ($, { place }) => $.evolve({ place }),
    ToggledOperation: ($, { id, open }) =>
      $.evolve({ opened: (opened) => (open ? id : opened === id ? null : opened) }),
    ClickedClear: ($) => $.evolve({ state: "all", place: null }),
    ClickedLoadMore: ($) => $.loadMore("operations"),
    ClickedRetry: ($) => $.run(RetryReads.make().pipe(Command.asNoop)),
  },
  view: (h, model) => {
    const filtered = model.state !== "all" || model.place !== null;
    const places = placesOf(h.queries);
    /** A project names its own operations; a wider feed says where each one ran. */
    const narrows = h.props.scope?.startsWith("project:") !== true;
    return h.div.class("flex min-w-0 flex-col").children(
      h.div.class("flex flex-wrap items-center gap-2 border-b px-4 py-2").children(
        ChoiceField(h, {
          key: "state",
          label: "Operation status",
          className: "w-44",
          value: model.state,
          choices: STATE_CHOICES,
          onPick: (state) => OperationsFeedMessage.PickedState({ state }),
        }),
        narrows
          ? PlaceField(h, {
              places,
              within: h.props.scope,
              place: model.place,
              onPick: (place) => OperationsFeedMessage.PickedPlace({ place }),
            })
          : null,
      ),
      PagedList(h, {
        read: h.queries.operations,
        what: "operations",
        onRetry: OperationsFeedMessage.ClickedRetry(),
        onLoadMore: OperationsFeedMessage.ClickedLoadMore(),
        children: (operations) => [
          operations.length === 0
            ? filtered
              ? NoMatch(h, {
                  title: "No matching operations",
                  clear: "Clear filters",
                  onClear: OperationsFeedMessage.ClickedClear(),
                })
              : EmptyState(h, { icon: "pulse", title: "No operations yet" })
            : h.ul
                .attr("aria-label", "Operations")
                .children(
                  operations.map((operation) =>
                    OperationRow(
                      h,
                      operation,
                      model.opened === operation.id,
                      narrows ? placeName(places, operation.scope) : null,
                    ),
                  ),
                ),
        ],
      }),
    );
  },
});

export const OperationsFeedScreen = Html.component({
  name: "OperationsFeedScreen",
  props: Schema.Struct({ scope: Schema.NullOr(Runtime.Place) }),
  model: Schema.Struct({}),
  message: UiSchema.TaggedEnum({}),
  reads: { viewport: Viewport },
}).make({
  init: () => ({}),
  update: {},
  view: (h) =>
    Page(h, {
      shell: h.reads.viewport.shell,
      title: "Operations",
      children: [
        Card(h).children(OperationsFeed(h, { key: "feed", props: { scope: h.props.scope } })),
      ],
    }),
});
