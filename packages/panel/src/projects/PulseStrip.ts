import { Catalog } from "@alloco/contract";
import * as Schema from "effect/Schema";
import { UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { readingQueries, readingsOf } from "../server/ServerReadings.ts";
import {
  formatMemory,
  formatPair,
  formatRate,
  type Pulse,
  pulseOf,
  shareOf,
  SortKey,
  totalRate,
} from "../server/telemetry.ts";
import { PlainButton } from "../ui/Button.ts";
import { cn } from "../ui/cn.ts";
import { cores } from "../ui/format.ts";
import { Icon } from "../ui/Icons.ts";
import { cpuFigure, percent, usageTone } from "../ui/Usage.ts";

const PulseStripMessage = UiSchema.TaggedEnum({ Toggled: { key: SortKey } });
const PulseStripEvents = UiSchema.TaggedEnum({ Sorted: { key: Schema.NullOr(SortKey) } });

interface Figure {
  readonly key: "cpu" | "memory" | "network";
  readonly label: string;
  readonly reporting: number;
  readonly value: string;
  readonly tone: string | undefined;
  readonly detail: string | readonly [incoming: string, outgoing: string] | null;
}

const WAITING = "Awaiting samples";

const figuresOf = (pulse: Pulse): ReadonlyArray<Figure> => {
  const { cpu, memory, rate, active, reporting, reportingRate } = pulse;
  const off = active === 0;
  const waiting = reporting === 0;
  const share = (key: "cpu" | "memory", label: string, detail: string): Figure => ({
    key,
    label,
    reporting,
    value: off ? "Off" : waiting ? "–" : percent(shareOf(pulse[key])),
    tone: usageTone(shareOf(pulse[key])),
    detail: off ? null : waiting ? WAITING : detail,
  });
  return [
    share("cpu", "CPU", `${cpuFigure(cpu.used)} / ${cores(cpu.held)}`),
    share("memory", "Memory", formatPair(formatMemory(memory.used), formatMemory(memory.held))),
    {
      key: "network",
      label: "Network",
      reporting: reportingRate,
      value: off ? "Off" : rate === null ? "–" : formatRate(totalRate(rate)),
      tone: undefined,
      detail: off
        ? null
        : rate === null
          ? WAITING
          : [formatRate(rate.rxBytesPerSec), formatRate(rate.txBytesPerSec)],
    },
  ];
};

/** What a project's servers use together. Each figure sorts the servers below by it. */
export const PulseStrip = Html.component({
  name: "PulseStrip",
  props: Schema.Struct({
    units: Schema.Array(Schema.toType(Catalog.Unit)),
    sort: Schema.NullOr(SortKey),
  }),
  model: Schema.Struct({}),
  message: PulseStripMessage,
  events: PulseStripEvents,
  queries: readingQueries,
}).make({
  init: () => ({}),
  update: {
    Toggled: ($, { key }) =>
      $.emit(PulseStripEvents.Sorted({ key: $.props.sort === key ? null : key })),
  },
  view: (h) => {
    const pulse = pulseOf(h.props.units, readingsOf(h.queries.readings));
    return h.div
      .class("grid grid-cols-3 gap-1 rounded-xl bg-card p-1 ring-1 ring-foreground/10")
      .attrs({ role: "group", "aria-label": "Sort servers" })
      .children(
        figuresOf(pulse).map(({ key, label, reporting, value, tone, detail }) => {
          const active = h.props.sort === key;
          const coverage =
            reporting === 0 || reporting === pulse.active ? null : `${reporting}/${pulse.active}`;
          return PlainButton(h)
            .key(key)
            .class(
              // oxlint-disable-next-line alloco/no-width-keyed-target-size -- a wide tile lays its reading out in a row and grows to 56px; it never shrinks the target.
              "group flex min-w-0 cursor-pointer flex-col gap-1 rounded-lg px-2 py-2 text-left focus-ring transition-colors hover:bg-muted/50 phone:px-3 desk:@xl:px-4 desk:@5xl:min-h-14 desk:@5xl:flex-row desk:@5xl:items-center desk:@5xl:gap-3",
              active && "bg-muted hover:bg-muted",
            )
            .attrs({
              "aria-label": `${label}, ${active ? "clear sort" : "sort servers highest first"}`,
              "aria-describedby": h.id(key),
              "aria-pressed": `${active}`,
            })
            .on("click", PulseStripMessage.Toggled({ key }))
            .children(
              h.span
                .class(
                  "flex w-full items-center gap-1.5 text-xs font-medium text-muted-foreground desk:@5xl:w-auto desk:@5xl:shrink-0",
                )
                .children(
                  label,
                  coverage === null
                    ? null
                    : h.span
                        .class("text-2xs tabular-nums")
                        .children(
                          coverage,
                          h.span.class("hidden @5xl:hidden desk:@lg:inline").children(" reporting"),
                        ),
                  Icon(
                    h,
                    active ? "arrowDown" : "arrowsUpDown",
                    cn(
                      "size-3",
                      coverage !== null && "hidden @md:block",
                      active ? "text-foreground" : "opacity-60 group-hover:opacity-100",
                    ),
                  ),
                ),
              h.span
                .id(h.id(key))
                .class(
                  "flex w-full min-w-0 flex-col gap-x-2 tabular-nums @5xl:flex-row @5xl:items-center",
                )
                .children(
                  coverage === null
                    ? null
                    : h.span.class("sr-only").children(`${coverage} reporting, `),
                  h.span
                    .class(
                      cn(
                        "shrink-0 text-xs font-semibold tracking-tight whitespace-nowrap @sm:text-sm desk:@xs:text-sm desk:@md:text-lg",
                        key === "network" ? "@5xl:min-w-26" : "@5xl:min-w-12",
                        tone,
                      ),
                    )
                    .children(value),
                  h.span
                    .class(
                      "sr-only text-2xs text-muted-foreground @2xl:not-sr-only @3xl:text-xs @5xl:@max-6xl:text-2xs",
                    )
                    .children(
                      detail === null || typeof detail === "string"
                        ? detail
                        : h.span
                            .class(
                              "flex flex-wrap gap-x-1.5 font-mono whitespace-nowrap tabular-nums @5xl:flex-col",
                            )
                            .children(
                              h.span.children(
                                h.span.attr("aria-hidden", "true").children("↓ "),
                                h.span.class("sr-only").children("In "),
                                detail[0],
                              ),
                              h.span.children(
                                h.span.attr("aria-hidden", "true").children("↑ "),
                                h.span.class("sr-only").children("Out "),
                                detail[1],
                              ),
                            ),
                    ),
                ),
            );
        }),
      );
  },
});
