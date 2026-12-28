import * as DateTime from "effect/DateTime";
import type { Html } from "effect/ui/html";

import { paths } from "../navigation/routes.ts";
import { OperationDetail } from "../operations/OperationDetail.ts";
import type { Places } from "../operations/placeChoices.ts";
import { Button, PlainButton } from "../ui/Button.ts";
import { cn } from "../ui/cn.ts";
import { Fold } from "../ui/Fold.ts";
import { Hint } from "../ui/Hint.ts";
import { Icon } from "../ui/Icons.ts";
import { Link } from "../ui/Link.ts";
import { ActivityNote, NOTE } from "./ActivityNote.ts";
import {
  ACTIVITY_ICONS,
  ACTIVITY_TONES,
  activityClock,
  activityMoment,
  followUpOf,
  memberTime,
  oldestOf,
  saysServer,
  sentenceOf,
  serverIn,
  spanOf,
  spansDays,
  unknownServer,
} from "./activityWording.ts";
import { actorDisplay, type ActorView } from "./historyActor.ts";
import {
  type EventRow,
  type Group,
  groupReading,
  isGroup,
  type Item,
  readingOf,
} from "./historyTimeline.ts";
import { localSentence, namesServer, type Reading } from "./historyWording.ts";

/** Which feed a row is in. */
export interface ActivityPlace {
  readonly places: Places;
  /** The server whose page shows the feed, which its sentences then leave out. */
  readonly here: string | null;
  readonly search: string;
}

const ServerName = <M>(
  h: Html.H<M>,
  entry: EventRow & { readonly unitId: NonNullable<EventRow["unitId"]> },
  places: Places,
  linked: boolean,
) => {
  const server = serverIn(places, entry.unitId);
  if (server === null)
    return Hint(h, {
      key: `server-${entry.id}`,
      props: {
        text: entry.unitId,
        look: "relative z-2 touch-pad rounded-sm font-medium underline decoration-dotted focus-ring",
      },
      slots: { content: [unknownServer(entry.unitId)] },
    });
  const label = [
    server.project === null
      ? null
      : h.span.class("font-normal text-muted-foreground").children(`${server.project} / `),
    server.name,
  ];
  return linked
    ? Link(h, paths.server(entry.unitId, "overview", entry.organisationId))
        .class("relative z-2 font-medium hover:underline")
        .children(label)
    : h.span.class("font-medium").children(label);
};

export const Sentence = <M>(
  h: Html.H<M>,
  options: {
    readonly entry: EventRow;
    readonly reading: Reading;
    readonly place: ActivityPlace;
    readonly linked: boolean;
  },
) => {
  const { entry, reading, place, linked } = options;
  const { unitId } = entry;
  if (unitId !== null && unitId === place.here) return [localSentence(reading)];
  if (unitId === null || !saysServer(entry, place.places, place.here)) return [reading.before];
  return [
    reading.before,
    namesServer(entry.verb) ? " " : " on ",
    ServerName(h, { ...entry, unitId }, place.places, linked),
    reading.after === "" ? null : ` ${reading.after}`,
  ];
};

const MARK_TONES: Readonly<Record<ActorView["kind"], string>> = {
  system: "rounded-sm bg-foreground/10 text-foreground",
  agent: "bg-info/15 text-info-foreground",
  person: "bg-accent",
  organisation: "bg-accent",
};

const ActorMark = <M>(h: Html.H<M>, actor: ActorView) =>
  h.span
    .class(
      cn(
        "relative flex size-4 shrink-0 items-center justify-center rounded-full text-2xs font-medium select-none after:absolute after:inset-0 after:rounded-[inherit] after:border after:border-border after:mix-blend-darken dark:after:mix-blend-lighten [&_svg]:size-2.5",
        MARK_TONES[actor.kind],
      ),
    )
    .attrs({ "data-slot": "avatar", "aria-hidden": "true" })
    .children(
      actor.kind === "agent"
        ? Icon(h, "bot")
        : actor.kind === "system"
          ? Icon(h, "cog")
          : actor.kind === "organisation"
            ? Icon(h, "building")
            : actor.removed
              ? Icon(h, "user")
              : actor.name.slice(0, 1).toUpperCase(),
    );

const Facts = <M>(h: Html.H<M>, entry: EventRow) => {
  const actor = actorDisplay(entry);
  return h.div
    .class(
      "col-start-2 flex min-w-0 items-baseline gap-2 text-xs text-muted-foreground @xl:contents phone:justify-between",
    )
    .children(
      h.span
        .class("flex min-w-0 items-start gap-1.5 @xl:col-start-3 @xl:pt-1.5")
        .children(
          ActorMark(h, actor),
          h.span
            .class("min-w-0 wrap-anywhere")
            .children(
              h.span.class(actor.removed ? "italic" : "text-foreground/80").children(actor.name),
              actor.owner === null
                ? null
                : h.span.class("block").children(`agent of ${actor.owner}`),
            ),
        ),
      Hint(h, {
        key: `time-${entry.id}`,
        props: {
          text: activityMoment(entry.at),
          look: "relative z-2 shrink-0 cursor-help font-mono tabular-nums underline decoration-muted-foreground/40 decoration-dotted underline-offset-2 @xl:pt-1.5 pointer-coarse:pointer-events-none",
          attrs: { tabindex: "-1" },
        },
        slots: {
          content: [
            h.time.attr("datetime", DateTime.formatIso(entry.at)).children(activityClock(entry.at)),
          ],
        },
      }),
    );
};

const NOTE_LINES = 8;

const CUE =
  "col-start-3 row-start-1 mt-1 size-4 text-muted-foreground group-hover/row:text-foreground motion-reduce:transition-none @xl:col-start-5 @xl:mt-1.5";

export const ActivityTile = <M>(h: Html.H<M>, reading: Reading, className?: string) =>
  h.span
    .class(
      cn(
        "flex size-7 shrink-0 items-center justify-center rounded-md ring-1 ring-inset [&_svg]:size-3.5",
        ACTIVITY_TONES[reading.tone],
        className,
      ),
    )
    .children(Icon(h, ACTIVITY_ICONS[reading.glyph]));

const Line = <M>(
  h: Html.H<M>,
  options: {
    readonly entry: EventRow;
    readonly reading: Reading;
    readonly place: ActivityPlace;
    readonly linked: boolean;
    readonly cue: "open" | "closed" | "go" | null;
    /** What a group shows in place of a note. */
    readonly grouped?: { readonly span: string | null };
  },
) => {
  const { entry, reading, place, cue, grouped } = options;
  const { note } = reading;
  return h.div
    .class(
      "grid grid-cols-activity items-start gap-x-2 gap-y-0.5 @sm:gap-x-3 @xl:grid-cols-activity-wide",
    )
    .children(
      ActivityTile(
        h,
        reading,
        cn(
          "relative row-span-2 self-start bg-card @xl:row-span-1",
          ACTIVITY_TONES[reading.tone],
          grouped !== undefined && "tile-stack",
        ),
      ),
      h.div
        .class("min-w-0 @xl:pt-1")
        .children(
          h.p
            .class("text-sm leading-5 wrap-anywhere text-foreground phone:text-pretty")
            .children(...Sentence(h, options)),
          grouped !== undefined
            ? grouped.span === null
              ? null
              : h.p.class(NOTE).children(grouped.span)
            : note === null
              ? null
              : note.split("\n").length <= NOTE_LINES
                ? h.p.class(NOTE).children(note)
                : ActivityNote(h, { key: "note", props: { text: note, search: place.search } }),
        ),
      Facts(h, entry),
      cue === null
        ? null
        : cue === "go"
          ? Icon(h, "arrowRight", cn(CUE, "transition group-hover/row:translate-x-0.5"))
          : Icon(
              h,
              "chevronRight",
              cn(
                CUE,
                "transition-transform duration-200 ease-panel",
                cue === "open" && "rotate-90",
              ),
            ),
    );
};

const BOX = "relative rounded-lg px-3 py-2";
const PRESSABLE =
  "group/row transition-colors hover:bg-muted/50 has-[[data-row]:focus-visible]:bg-muted/50 has-[[data-row]:focus-visible]:ring-3 has-[[data-row]:focus-visible]:ring-ring/35";
const COVER = "absolute inset-0 z-1 cursor-pointer rounded-lg outline-none";

const MEMBERS_SHOWN = 50;

/** Marks in the opened entries that a group shows all it holds. */
const allOf = (group: Group) => `all:${oldestOf(group).id}`;

interface Toggling<M> {
  readonly opened: ReadonlyArray<string>;
  readonly onToggle: (ids: ReadonlyArray<string>, open: boolean) => M;
}

const Member = <M>(h: Html.H<M>, entry: EventRow, dated: boolean, place: ActivityPlace) => {
  const to = followUpOf(entry, place.places, place.here);
  const reading = readingOf(entry);
  const said = `${sentenceOf(entry, reading, place.places, place.here)}, ${activityMoment(entry.at)}`;
  return h.li.key(entry.id).children(
    h.div
      .class(
        "group/row relative flex items-center gap-3 rounded-md py-1.5 pr-3 pl-12 text-xs transition-colors has-focus-visible:ring-3 has-focus-visible:ring-ring/35 @sm:pl-13 pointer-coarse:min-h-11 [&:has(a)]:hover:bg-muted/50",
      )
      .children(
        h.time
          .class("shrink-0 font-mono text-muted-foreground tabular-nums")
          .attrs({ "aria-hidden": "true", datetime: DateTime.formatIso(entry.at) })
          .children(memberTime(entry.at, dated)),
        h.span
          .class("min-w-0 flex-1 truncate font-mono text-foreground/80")
          .attr("aria-hidden", "true")
          .children(reading.note),
        to === null
          ? h.span.class("sr-only").children(said)
          : Icon(
              h,
              "arrowRight",
              "size-3.5 shrink-0 text-muted-foreground transition group-hover/row:translate-x-0.5 group-hover/row:text-foreground motion-reduce:transition-none",
            ),
        to === null
          ? null
          : Link(h, to).class("absolute inset-0 rounded-md outline-none").attr("aria-label", said),
      ),
  );
};

const GroupRow = <M>(h: Html.H<M>, group: Group, place: ActivityPlace, state: Toggling<M>) => {
  const [newest] = group.entries;
  const actor = actorDisplay(newest);
  const reading = groupReading(group);
  const span = spanOf(group);
  const who = actor.owner === null ? actor.name : `${actor.name}, agent of ${actor.owner}`;
  const ids = group.entries.map(({ id }) => id);
  const open = ids.some((id) => state.opened.includes(id));
  const all = state.opened.includes(allOf(group));
  const shown = all ? group.entries : group.entries.slice(0, MEMBERS_SHOWN);
  return Fold(h, {
    key: `group-${newest.id}`,
    open,
    onToggle: (next) => state.onToggle(ids, next),
    head: (trigger) => [
      h.div.class(BOX, PRESSABLE).children(
        h.div.attr("aria-hidden", "true").children(
          Line(h, {
            entry: newest,
            reading,
            place,
            linked: false,
            cue: open ? "open" : "closed",
            grouped: { span },
          }),
        ),
        trigger(PlainButton(h))
          .class(COVER)
          .attrs({
            "data-row": "",
            "aria-label": `${sentenceOf(newest, reading, place.places, place.here)}, ${span ?? `at ${activityClock(newest.at)}`}, ${who}`,
          }),
      ),
    ],
    children: [
      h.ol
        .class("mt-0.5 mb-1 rounded-lg bg-muted/40 py-1")
        .children(shown.map((entry) => Member(h, entry, spansDays(group), place))),
      shown.length === group.entries.length
        ? null
        : h.div.class("pb-1 pl-12 @sm:pl-13").children(
            Button(h, {
              size: "sm",
              variant: "ghost",
              onPress: state.onToggle([allOf(group)], true),
              children: [`Show all ${group.entries.length}`],
            }),
          ),
    ],
  });
};

const EntryRow = <M>(h: Html.H<M>, entry: EventRow, place: ActivityPlace, state: Toggling<M>) => {
  const reading = readingOf(entry);
  const said = sentenceOf(entry, reading, place.places, place.here);
  const { operationId } = entry;
  if (operationId !== null) {
    const open = state.opened.includes(entry.id);
    return Fold(h, {
      key: `steps-${entry.id}`,
      open,
      onToggle: (next) => state.onToggle([entry.id], next),
      head: (trigger) => [
        h.div.class(BOX, PRESSABLE).children(
          open
            ? h.span
                .class(
                  "absolute top-9 bottom-0 left-6.5 hidden border-l border-input group-last/entry:block",
                )
                .attrs({ "aria-hidden": "true", "data-rail": "" })
            : null,
          Line(h, { entry, reading, place, linked: true, cue: open ? "open" : "closed" }),
          trigger(PlainButton(h))
            .class(COVER)
            .attrs({ "data-row": "", "aria-label": `${said}, details` }),
        ),
      ],
      children: [
        h.div
          .class("pr-3 pb-1 pl-6.5")
          .children(OperationDetail(h, { key: "steps", props: { operationId, timeline: true } })),
      ],
    });
  }
  const to = followUpOf(entry, place.places, place.here);
  if (to === null)
    return h.div.class(BOX).children(Line(h, { entry, reading, place, linked: true, cue: null }));
  return h.div
    .class(
      BOX,
      "group/row transition-colors hover:bg-muted/50 has-focus-visible:ring-3 has-focus-visible:ring-ring/35",
    )
    .children(
      Line(h, { entry, reading, place, linked: false, cue: "go" }),
      Link(h, to).class("absolute inset-0 z-1 rounded-lg outline-none").attr("aria-label", said),
    );
};

export const ActivityRow = <M>(
  h: Html.H<M>,
  item: Item,
  place: ActivityPlace,
  state: Toggling<M>,
) =>
  h.li
    .key(isGroup(item) ? `group:${oldestOf(item).id}` : item.id)
    .class("group/entry relative")
    .children(
      h.span
        .class(
          "absolute top-9 -bottom-2 left-6.5 z-1 border-l border-input group-last/entry:hidden",
        )
        .attrs({ "aria-hidden": "true", "data-rail": "" }),
      isGroup(item) ? GroupRow(h, item, place, state) : EntryRow(h, item, place, state),
    );
