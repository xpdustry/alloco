import { Ids } from "@alloco/contract";
import { AsyncResult } from "effect/reactivity";
import * as Schema from "effect/Schema";
import { Command, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { GetUnit } from "../api/queries.ts";
import { RetryReads } from "../api/refetch.ts";
import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import { type ActivityPlace, ActivityTile, Sentence } from "../history/ActivityRow.ts";
import { followUpOf, sentenceOf } from "../history/activityWords.ts";
import { actorDisplay } from "../history/historyActor.ts";
import { ListHistory } from "../history/historyApi.ts";
import { digest, type EventRow, readingOf } from "../history/historyTimeline.ts";
import { paths } from "../navigation/routes.ts";
import { ProblemBanner } from "../ui/Callout.ts";
import { cn } from "../ui/cn.ts";
import { Group } from "../ui/Group.ts";
import { GroupLink } from "../ui/GroupLink.ts";
import { Spinner } from "../ui/Icons.ts";
import { Link } from "../ui/Link.ts";
import { RelativeTime } from "../ui/RelativeTime.ts";

const RecentActivityMessage = UiSchema.TaggedEnum({ ClickedRetry: {} });
type H = Html.H<typeof RecentActivityMessage.Type>;

export const historyOf = (unitId: Ids.UnitId) =>
  ({ scope: `unit:${unitId}`, category: null, person: null, search: null }) as const;

const Row = (h: H, entry: EventRow, place: ActivityPlace) => {
  const reading = readingOf(entry);
  const actor = actorDisplay(entry);
  const to = followUpOf(entry, place.places, place.here);
  return h.li
    .key(entry.id)
    .class(cn("relative flex items-center gap-2.5 px-4 py-2", to !== null && "hover:bg-muted/40"))
    .children(
      ActivityTile(h, reading),
      h.div
        .class("min-w-0 flex-1")
        .children(
          h.p
            .class("line-clamp-2 text-sm leading-5 wrap-anywhere phone:text-pretty")
            .children(...Sentence(h, { entry, reading, place, linked: false })),
          h.p
            .class("truncate text-xs text-muted-foreground")
            .children(
              actor.owner === null ? actor.name : `${actor.name} (agent of ${actor.owner})`,
            ),
        ),
      h.span
        .class("relative z-2 text-xs text-muted-foreground")
        .children(RelativeTime(h, { key: "at", props: { at: entry.at } })),
      to === null
        ? null
        : Link(h, to)
            .class("absolute inset-0 focus-ring-inset")
            .attr("aria-label", sentenceOf(entry, reading, place.places, place.here)),
    );
};

export const RecentActivity = Html.component({
  name: "RecentActivity",
  props: Schema.Struct({
    unitId: Ids.UnitId,
    orgId: Schema.NullOr(Ids.OrgId),
    limit: Schema.Int,
  }),
  model: Schema.Struct({}),
  message: RecentActivityMessage,
  queries: {
    history: { query: ListHistory, args: ({ props }) => historyOf(props.unitId) },
    unit: { query: GetUnit, args: ({ props }) => ({ params: { unitId: props.unitId } }) },
  },
}).make({
  init: () => ({}),
  update: { ClickedRetry: ($) => $.run(RetryReads.make().pipe(Command.asNoop)) },
  view: (h) => {
    const { unitId, orgId, limit } = h.props;
    const { history } = h.queries;
    const entries = retainedQueryValue(history)?.items ?? null;
    const unit = retainedQueryValue(h.queries.unit)?.unit ?? null;
    const place: ActivityPlace = {
      here: unitId,
      search: "",
      places: {
        node: false,
        organisationsAnswered: true,
        known:
          unit === null
            ? []
            : [
                {
                  place: `unit:${unitId}`,
                  kind: "Server",
                  id: unitId,
                  name: unit.name,
                  project: unit.projectId,
                  org: orgId,
                },
              ],
      },
    };
    return Group(h, {
      id: h.id("activity"),
      title: "Recent activity",
      icon: "history",
      actions: [
        GroupLink(h, {
          to: paths.server(unitId, "history", orgId),
          label: "View all",
          about: "activity",
        }),
      ],
      children: [
        entries === null
          ? h.div.class("m-4").children(
              AsyncResult.isFailure(history)
                ? ProblemBanner(h, {
                    error: history.cause,
                    retry: {
                      onPress: RecentActivityMessage.ClickedRetry(),
                      pending: history.waiting,
                    },
                  })
                : Spinner(h, "mx-auto text-muted-foreground"),
            )
          : entries.length === 0
            ? h.p.class("px-4 py-3 text-sm text-muted-foreground").children("No activity yet")
            : h.ol.class("divide-y divide-border/60").children(
                digest(entries)
                  .slice(0, limit)
                  .map((entry) => Row(h, entry, place)),
              ),
      ],
    });
  },
});
