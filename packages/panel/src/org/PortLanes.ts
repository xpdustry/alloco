import { Command } from "effect/ui";
import { Html, HtmlCommand } from "effect/ui/html";

import { Button, PlainButton } from "../ui/Button.ts";
import { FoldPanel } from "../ui/Fold.ts";
import { plural } from "../ui/format.ts";
import { Glide } from "../ui/Glide.ts";
import { Icon } from "../ui/Icons.ts";
import { FocusFirstInput } from "../ui/keepsFocus.ts";
import { NumberPicker } from "../ui/NumberPicker.ts";
import { RemoveButton } from "../ui/RemoveButton.ts";
import {
  freeBlock,
  type Lane,
  laneOf,
  laneProblem,
  laneRoom,
  type Neighbour,
  nextKey,
  POOL_START,
  putBack,
  sizeLimits,
  spanOf,
  splitLane,
  strandedBy,
} from "./portLayout.ts";
import {
  countOf,
  numberOf,
  portOf,
  type PortSpan,
  rangeLabel,
  sizeOf,
  usedIn,
} from "./portRanges.ts";

const LaneStart = Html.ref("PortLaneStart", "input");
const AddRange = Html.ref("PortLaneAdd", "button");

/** For a press that takes its own button away: goes on at a range, or where one is added. */
export const focusOn = (key: number | null) =>
  HtmlCommand.Focus.make({
    ref: key === null ? AddRange : LaneStart.at(`${key}`),
    options: { preventScroll: true },
  }).pipe(Command.asNoop);

export interface Told {
  readonly key: number;
  readonly up: boolean;
}

interface Fix<M> {
  readonly label: string;
  readonly onPress: M;
}

const ErrorWithFix = <M>(h: Html.H<M>, message: string, fixes: ReadonlyArray<Fix<M>>) =>
  h.p
    .class("flex flex-wrap items-center gap-x-3 text-xs text-destructive")
    .attr("role", "alert")
    .children(
      message,
      fixes.map((fix) =>
        PlainButton(h)
          .key(fix.label)
          .class(
            "touch-target relative rounded-sm font-medium text-foreground underline underline-offset-4 focus-ring pointer-coarse:min-h-11",
          )
          .on("click", fix.onPress)
          .children(fix.label),
      ),
    );

const inUseText = (ports: ReadonlyArray<number>) => {
  if (ports.length === 1) return `Port ${ports[0]} is still in use.`;
  const listed =
    ports.length > 5
      ? `${ports.slice(0, 5).join(", ")} and ${ports.length - 5} more`
      : ports.join(", ");
  return `Ports still in use: ${listed}.`;
};

export const LimitReason = <M>(h: Html.H<M>, reason: string | null) =>
  FoldPanel(h, {
    key: "reason",
    open: reason !== null,
    children: [
      h.p
        .class("pt-1.5 text-xs text-muted-foreground")
        .attr("role", "status")
        .children(reason ?? ""),
    ],
  });

export const PortLanes = <M>(
  h: Html.H<M>,
  options: {
    readonly lanes: ReadonlyArray<Lane>;
    readonly original: ReadonlyArray<PortSpan>;
    readonly neighbours: ReadonlyArray<Neighbour>;
    readonly used: ReadonlyArray<number>;
    readonly disabled: boolean;
    readonly added: number | null;
    readonly told: Told | null;
    readonly onLanes: (lanes: ReadonlyArray<Lane>, added: number | null) => M;
    readonly onTell: (told: Told) => M;
  },
) => {
  const { lanes, original, neighbours, used, disabled, added, told, onLanes, onTell } = options;
  const stranded = strandedBy(lanes, original, used);
  const removed = stranded.filter(({ key }) => !lanes.some((lane) => lane.key === key));
  const spans = lanes.flatMap((lane) => {
    const span = spanOf(lane);
    return span === null ? [] : [span];
  });
  const after = Math.max(POOL_START, ...spans.map(({ toPort }) => toPort + 1));
  const taken = [...neighbours.map(({ span }) => span), ...spans];
  const next = freeBlock(taken, 1, after);
  const fresh = nextKey(lanes, original);
  const replace = (key: number, next: ReadonlyArray<Lane>, added: number | null = null) =>
    onLanes(
      lanes.flatMap((lane) => (lane.key === key ? next : [lane])),
      added,
    );
  const append = (span: PortSpan | null) =>
    onLanes(
      [...lanes, span === null ? { key: fresh, start: "", size: "1" } : laneOf(span, fresh)],
      fresh,
    );
  const stillInUse = ({ key, ports, was }: (typeof stranded)[number]) =>
    ErrorWithFix(
      h,
      inUseText(ports),
      was === null
        ? []
        : [
            {
              label: `Restore ${rangeLabel(was)}`,
              onPress: onLanes(putBack(lanes, original, ports), key),
            },
          ],
    );
  const removedBefore = (index: number) =>
    removed
      .filter(
        ({ key }) =>
          lanes.findIndex((lane) => lane.key > key && lane.key < original.length) === index,
      )
      .map((each) =>
        h.li
          .key(`removed:${each.key}`)
          .class("flex flex-wrap items-center gap-x-3 gap-y-0.5 px-4 py-2.5")
          .children(
            each.was === null
              ? null
              : h.span
                  .class("font-mono text-xs text-muted-foreground line-through")
                  .children(rangeLabel(each.was)),
            stillInUse(each),
          ),
      );
  const LaneRow = (lane: Lane, index: number) => {
    const span = spanOf(lane);
    const problem = laneProblem(lanes, index, neighbours, used);
    const lost = stranded.find(({ key }) => key === lane.key);
    const invalid = problem !== null || lost !== undefined;
    const named = span === null ? `range ${index + 1}` : rangeLabel(span);
    const inUse = span === null ? 0 : usedIn(span, used);
    const start = portOf(lane.start);
    const size = countOf(lane.size);
    const limits = sizeLimits(start, laneRoom(lanes, index, neighbours), used);
    const limitsId = h.id(`port-limits-${lane.key}`);
    const shown = told?.key === lane.key ? (told.up ? limits.grow : limits.shrink) : null;
    const row = h.li
      .key(`range:${lane.key}`)
      .class("flex flex-col gap-1.5 px-4 py-2.5")
      .attr("data-range-key", `${lane.key}`)
      .children(
        h.div.children(
          h.div.class("flex flex-wrap items-center gap-x-3 gap-y-1.5").children(
            h.span.class("size-2 shrink-0 rounded-full bg-addr-port").attr("aria-hidden", "true"),
            NumberPicker(h, {
              key: `start:${lane.key}`,
              label: `Start port of ${named}`,
              value: numberOf(lane.start),
              min: 1,
              max: 65_535,
              buttons: false,
              invalid,
              disabled,
              className: "w-24 phone:w-20",
              decorate: (input) => input.ref(LaneStart.at(`${lane.key}`)),
              onValue: (value) =>
                replace(lane.key, [{ ...lane, start: value === null ? "" : `${value}` }]),
            }),
            NumberPicker(h, {
              key: `size:${lane.key}`,
              label: `Number of ports in ${named}`,
              value: numberOf(lane.size),
              min: size === null ? 1 : Math.min(limits.min, size),
              max:
                limits.max === undefined || size === null ? limits.max : Math.max(limits.max, size),
              invalid,
              disabled,
              className: "w-32 phone:w-36",
              describedBy: limitsId,
              decreaseLabel: `Remove a port from ${named}`,
              increaseLabel: `Add a port to ${named}`,
              onValue: (value) =>
                replace(lane.key, [{ ...lane, size: value === null ? "" : `${value}` }]),
              onBound: (direction) => onTell({ key: lane.key, up: direction === 1 }),
            }),
            h.span
              .class("sr-only")
              .id(limitsId)
              .children([limits.shrink, limits.grow].filter((each) => each !== null).join(" ")),
            h.span
              .class("flex min-w-0 flex-1 items-center gap-3 phone:order-last phone:basis-full")
              .children(
                h.span
                  .class("flex min-w-0 items-baseline gap-2 text-xs tabular-nums")
                  .attr("aria-live", "polite")
                  .children(
                    h.span
                      .class("font-mono text-sm text-foreground")
                      .children(span === null ? "–" : rangeLabel(span)),
                    h.span
                      .class("text-muted-foreground")
                      .children(span === null ? "" : `${inUse} of ${sizeOf(span)} used`),
                  ),
                Button(h, {
                  variant: "ghost",
                  size: "sm",
                  className: "ml-auto text-muted-foreground",
                  label: `Split ${named}`,
                  disabled: disabled || span === null || sizeOf(span) < 2,
                  onPress: replace(lane.key, splitLane(lane, fresh), fresh),
                  children: ["Split"],
                }),
              ),
            h.span.class("phone:ml-auto").children(
              RemoveButton(h, {
                key: `range:${lane.key}`,
                label: `Remove ${named}`,
                disabled,
                onPress: replace(lane.key, []),
              }),
            ),
          ),
          LimitReason(h, shown),
        ),
        problem === null
          ? lost === undefined
            ? null
            : stillInUse(lost)
          : ErrorWithFix(
              h,
              problem.message,
              problem.fixes.map((fix) => ({
                label: fix.label,
                onPress: replace(lane.key, [laneOf(fix.span, lane.key)], lane.key),
              })),
            ),
      );
    return added === lane.key ? row.onMount(FocusFirstInput()) : row;
  };
  return h.div.class("flex flex-col border-t").children(
    Glide(h, {
      content: h.ol.class("divide-y divide-border/60").attr("aria-label", "Port range draft"),
      rows: true,
      children: [
        lanes.length === 0 && removed.length === 0
          ? h.li
              .key("none")
              .class("px-4 py-3 text-sm text-muted-foreground")
              .children(
                "No port ranges assigned. Servers in this organisation cannot publish public ports.",
              )
          : null,
        ...lanes.flatMap((lane, index) => [...removedBefore(index), LaneRow(lane, index)]),
        ...removedBefore(-1),
      ],
    }),
    h.div.class("flex flex-wrap gap-2 px-4 py-2.5").children(
      Button(h, {
        variant: "ghost",
        size: "sm",
        disabled,
        reveals: true,
        onPress: append(next),
        children: [Icon(h, "plus"), "Add ports"],
      }).ref(AddRange),
    ),
  );
};

export const usedOfText = (used: number, total: number, complete: boolean) =>
  `${complete ? "" : "≥ "}${used} of ${plural(total, "port")} used`;
