import { Catalog, Ids } from "@alloco/contract";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import { UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import { ListProjectBackups } from "../backups/backupsApi.ts";
import { isRestorePoint } from "../backups/backupWording.ts";
import { ListHistory } from "../history/historyApi.ts";
import { paths, type ServerTab } from "../navigation/routes.ts";
import { Card } from "../ui/Card.ts";
import { Icon, type IconName } from "../ui/Icons.ts";
import { Link } from "../ui/Link.ts";
import { Moment } from "../ui/RelativeTime.ts";
import { historyOf } from "./RecentActivity.ts";

const Quiet = UiSchema.TaggedEnum({});
type H = Html.H<typeof Quiet.Type>;

const Section = (
  h: H,
  options: {
    readonly to: string;
    readonly tab: ServerTab;
    readonly icon: IconName;
    readonly label: string;
    readonly at: DateTime.Utc | null;
  },
) =>
  Link(h, options.to)
    .key(options.tab)
    .class(
      "flex min-h-13 items-center gap-3 px-4 py-2 text-sm font-medium text-foreground focus-ring-inset active:bg-accent",
    )
    .children(
      h.span
        .class("grid size-8 shrink-0 place-items-center rounded-lg tile-ink [&_svg]:size-4.5")
        .attrs({ "data-slot": "tile", "aria-hidden": "true" })
        .children(Icon(h, options.icon)),
      h.span.class("min-w-0 flex-1 truncate").children(options.label),
      options.at === null
        ? null
        : h.span
            .class("text-xs font-normal text-muted-foreground tabular-nums")
            .children(Moment(h, { key: options.tab, props: { at: options.at } })),
      Icon(h, "chevronRight", "size-4 shrink-0 text-muted-foreground"),
    );

/** Leads from the overview on a phone to the sections that its strip scrolls out of view. */
export const QuickSections = Html.component({
  name: "QuickSections",
  props: Schema.Struct({
    unit: Catalog.Unit,
    orgId: Schema.NullOr(Ids.OrgId),
    showsBackups: Schema.Boolean,
    readsBackups: Schema.Boolean,
    showsSettings: Schema.Boolean,
  }),
  model: Schema.Struct({}),
  message: Quiet,
  queries: {
    history: { query: ListHistory, args: ({ props }) => historyOf(props.unit.id) },
    backups: {
      query: ListProjectBackups,
      args: ({ props }) =>
        props.readsBackups ? { params: { projectId: props.unit.projectId } } : undefined,
    },
  },
}).make({
  init: () => ({}),
  update: {},
  view: (h) => {
    const { unit, orgId, showsBackups, readsBackups, showsSettings } = h.props;
    const mounted = new Set(unit.config?.mounts.map(({ volumeId }) => volumeId));
    const backups = readsBackups ? (retainedQueryValue(h.queries.backups)?.backups ?? []) : [];
    const newest = backups
      .filter((backup) => isRestorePoint(backup) && mounted.has(backup.volume.id))
      .map(({ createdAt }) => createdAt)
      .toSorted((a, b) => DateTime.toEpochMillis(b) - DateTime.toEpochMillis(a))[0];
    const to = (tab: ServerTab) => paths.server(unit.id, tab, orgId);
    return h.nav.attr("aria-label", "Quick sections").children(
      Card(h)
        .class("divide-y divide-border/60")
        .children(
          showsBackups
            ? Section(h, {
                to: to("backups"),
                tab: "backups",
                icon: "archive",
                label: "Backups",
                at: newest ?? null,
              })
            : null,
          Section(h, {
            to: to("history"),
            tab: "history",
            icon: "activity",
            label: "Activity",
            at: retainedQueryValue(h.queries.history)?.items[0]?.at ?? null,
          }),
          showsSettings
            ? Section(h, {
                to: to("settings"),
                tab: "settings",
                icon: "settings",
                label: "Settings",
                at: null,
              })
            : null,
        ),
    );
  },
});
