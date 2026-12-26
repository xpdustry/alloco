import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { Mount } from "effect/ui";
import type { Html } from "effect/ui/html";

import { Button, PlainButton } from "../ui/Button.ts";
import { plural } from "../ui/format.ts";
import { Icon } from "../ui/Icons.ts";
import { RemoveButton } from "../ui/RemoveButton.ts";
import {
  freeBlock,
  type Lane,
  laneOf,
  laneProblem,
  laneRoom,
  type Neighbour,
  NEW_RANGE_SIZE,
  nextKey,
  POOL_START,
  putBack,
  shrinkBlock,
  spanOf,
  splitLane,
  strandedBy,
} from "./portLayout.ts";
import { type PortSpan, rangeLabel, sizeOf, usedIn } from "./portRanges.ts";
import { PortBox, SizeSteps } from "./PortSize.ts";

const FocusFirstInput = Mount.makeStream("FocusFirstInput", {}, (row: HTMLElement) =>
  Stream.fromEffect(
    Effect.sync(() => {
      const input = row.querySelector("input");
      input?.focus();
      input?.select();
    }),
  ).pipe(Stream.drain),
);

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

export const PortLanes = <M>(
  h: Html.H<M>,
  options: {
    readonly lanes: ReadonlyArray<Lane>;
    readonly original: ReadonlyArray<PortSpan>;
    readonly neighbours: ReadonlyArray<Neighbour>;
    readonly used: ReadonlyArray<number>;
    readonly disabled: boolean;
    readonly added: number | null;
    readonly onLanes: (lanes: ReadonlyArray<Lane>, added: number | null) => M;
  },
) => {
  const { lanes, original, neighbours, used, disabled, added, onLanes } = options;
  const stranded = strandedBy(lanes, original, used);
  const removed = stranded.filter(({ key }) => !lanes.some((lane) => lane.key === key));
  const spans = lanes.flatMap((lane) => {
    const span = spanOf(lane);
    return span === null ? [] : [span];
  });
  const after = Math.max(POOL_START, ...spans.map(({ toPort }) => toPort + 1));
  const taken = [...neighbours.map(({ span }) => span), ...spans];
  const room = freeBlock(taken, NEW_RANGE_SIZE, after);
  const single = freeBlock(taken, 1, after);
  const fresh = nextKey(lanes, original);
  const replace = (key: number, next: ReadonlyArray<Lane>) =>
    onLanes(
      lanes.flatMap((lane) => (lane.key === key ? next : [lane])),
      null,
    );
  const append = (span: PortSpan | null) =>
    onLanes(
      [...lanes, span === null ? { key: fresh, start: "", size: "1" } : laneOf(span, fresh)],
      fresh,
    );
  const stillInUse = ({ ports, was }: (typeof stranded)[number]) =>
    ErrorWithFix(
      h,
      inUseText(ports),
      was === null
        ? []
        : [
            {
              label: `Restore ${rangeLabel(was)}`,
              onPress: onLanes(putBack(lanes, original, ports), null),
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
    const problem = laneProblem(lanes, index, neighbours);
    const lost = stranded.find(({ key }) => key === lane.key);
    const invalid = problem !== null || lost !== undefined;
    const named = span === null ? `range ${index + 1}` : rangeLabel(span);
    const inUse = span === null ? 0 : usedIn(span, used);
    const row = h.li
      .key(`range:${lane.key}`)
      .class("flex flex-col gap-1.5 px-4 py-2.5")
      .attr("data-range-key", `${lane.key}`)
      .children(
        h.div.class("flex flex-wrap items-center gap-x-3 gap-y-2 phone:gap-x-2").children(
          h.span.class("size-2 shrink-0 rounded-full bg-addr-port").attr("aria-hidden", "true"),
          h.span.class("flex items-center gap-1.5 text-xs text-muted-foreground").children(
            PortBox(h, {
              label: `Start port of ${named}`,
              value: lane.start,
              invalid,
              disabled,
              className: "phone:w-20",
              onUpdate: (start) => replace(lane.key, [{ ...lane, start }]),
            }),
            h.span.class("phone:hidden").attr("aria-hidden", "true").children("+"),
            PortBox(h, {
              label: `Number of ports in ${named}`,
              value: lane.size,
              invalid,
              disabled,
              className: "w-18 phone:w-14",
              onUpdate: (size) => replace(lane.key, [{ ...lane, size }]),
            }),
            lane.size.trim() === "1" ? "port" : "ports",
          ),
          h.span
            .class("flex flex-wrap items-center gap-x-3 gap-y-2 phone:order-last phone:basis-full")
            .children(
              SizeSteps(h, {
                key: `range:${lane.key}`,
                what: named,
                size: lane.size,
                room: laneRoom(lanes, index, neighbours),
                shrink: span === null ? null : shrinkBlock(span, used),
                disabled,
                onSize: (size) => replace(lane.key, [{ ...lane, size }]),
              }),
              h.span
                .class("flex min-w-0 items-baseline gap-2 text-xs tabular-nums")
                .attr("aria-live", "polite")
                .children(
                  h.span
                    .class("font-mono text-sm text-foreground")
                    .children(span === null ? "–" : rangeLabel(span)),
                  inUse > 0
                    ? h.span.class("text-muted-foreground").children(`${inUse} used`)
                    : null,
                ),
            ),
          h.span.class("ml-auto flex items-center gap-1").children(
            Button(h, {
              variant: "ghost",
              size: "sm",
              className: "text-muted-foreground",
              label: `Split ${named}`,
              disabled: disabled || span === null || sizeOf(span) < 2,
              onPress: replace(lane.key, splitLane(lane, fresh)),
              children: ["Split"],
            }),
            RemoveButton(h, {
              key: `range:${lane.key}`,
              label: `Remove ${named}`,
              disabled,
              onPress: replace(lane.key, []),
            }),
          ),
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
                onPress: replace(lane.key, [laneOf(fix.span, lane.key)]),
              })),
            ),
      );
    return added === lane.key ? row.onMount(FocusFirstInput()) : row;
  };
  return h.div.class("flex flex-col border-t").children(
    lanes.length === 0 && removed.length === 0
      ? h.p
          .class("px-4 py-3 text-sm text-muted-foreground")
          .children(
            "No port ranges assigned. Servers in this organisation cannot publish public ports.",
          )
      : h.ol
          .class("divide-y divide-border/60")
          .attr("aria-label", "Port range draft")
          .children([
            ...lanes.flatMap((lane, index) => [...removedBefore(index), LaneRow(lane, index)]),
            ...removedBefore(-1),
          ]),
    h.div.class("flex flex-wrap gap-2 px-4 py-2.5").children(
      Button(h, {
        variant: "ghost",
        size: "sm",
        disabled,
        onPress: append(single),
        children: [Icon(h, "plus"), "Add single port"],
      }),
      Button(h, {
        variant: "ghost",
        size: "sm",
        className: "text-muted-foreground",
        disabled: disabled || room === null,
        onPress: append(room),
        children: [Icon(h, "plus"), "Add range"],
      }),
    ),
  );
};

export const usedOfText = (used: number, total: number, complete: boolean) =>
  `${complete ? "" : "≥ "}${used} of ${plural(total, "port")} used`;
