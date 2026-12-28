import { Catalog } from "@alloco/contract";
import * as Schema from "effect/Schema";
import { Html } from "effect/ui/html";

import { PhoneReadings, readingQueries, readingsOf } from "../server/ServerReadings.ts";
import { formatMemory, formatPair, type Pulse, pulseOf, shareOf } from "../server/telemetry.ts";
import { isRunning } from "../server/unitView.ts";
import { cn } from "../ui/cn.ts";
import { cores } from "../ui/format.ts";
import { cpuFigure, percent, UsageTotal, usageTone } from "../ui/Usage.ts";

const reporting = ({ reporting: read, active }: Pulse) =>
  read > 0 && read < active ? `${read}/${active} reporting` : null;

const Tone = Schema.NullOr(Schema.Literals(["danger", "warn"]));

const units = Schema.Array(Schema.toType(Catalog.FleetUnit));

const TileReadings = <M>(h: Html.H<M>, pulse: Pulse) =>
  pulse.active > 0 && pulse.reporting === 0
    ? h.p.class("mt-2 text-xs text-muted-foreground").children("Waiting for metrics…")
    : h.div.class("mt-auto grid grid-cols-2 gap-4 pt-1").children(
        UsageTotal(h, {
          label: "CPU",
          ...pulse.cpu,
          detail: `${cpuFigure(pulse.cpu.used)} / ${cores(pulse.cpu.held)}`,
        }),
        UsageTotal(h, {
          label: "Memory",
          ...pulse.memory,
          detail: formatPair(formatMemory(pulse.memory.used), formatMemory(pulse.memory.held)),
        }),
      );

const RowReadings = <M>(h: Html.H<M>, pulse: Pulse) =>
  h.div
    .class(
      "hidden w-32 shrink-0 grid-cols-2 gap-2 text-right font-mono text-xs tabular-nums @2xl:grid",
    )
    .children(
      pulse.active > 0 && pulse.reporting === 0
        ? h.span
            .key("waiting")
            .class("col-span-2 font-sans text-muted-foreground")
            .children("Waiting…")
        : (["cpu", "memory"] as const).map((key) => {
            const off = pulse[key].held === 0;
            const share = shareOf(pulse[key]);
            return h.span
              .key(key)
              .class((off ? "text-muted-foreground" : usageTone(share)) ?? "")
              .children(
                h.span.class("sr-only").children(key === "cpu" ? "CPU " : "Memory "),
                off ? "Off" : percent(share),
              );
          }),
    );

/** What a project's servers use together, redrawn alone when a reading comes. */
export const ProjectReadings = Html.component({
  name: "ProjectReadings",
  props: Schema.Struct({ units, look: Schema.Literals(["tile", "row", "phone"]) }),
  model: Schema.Struct({}),
  message: Schema.Never,
  queries: readingQueries,
}).make({
  init: () => ({}),
  update: ($) => $.model,
  view: (h) => {
    const pulse = pulseOf(h.props.units, readingsOf(h.queries.readings));
    const read = pulse.reporting > 0;
    switch (h.props.look) {
      case "tile":
        return TileReadings(h, pulse);
      case "row":
        return RowReadings(h, pulse);
      case "phone":
        return PhoneReadings(h, {
          active: pulse.active > 0,
          cpu: read ? shareOf(pulse.cpu) : undefined,
          memory: read ? shareOf(pulse.memory) : undefined,
        });
    }
  },
});

/** How many of a project's servers run, or report while some have yet to. */
export const ProjectCount = Html.component({
  name: "ProjectCount",
  props: Schema.Struct({ units, tone: Tone, phone: Schema.Boolean }),
  model: Schema.Struct({}),
  message: Schema.Never,
  queries: readingQueries,
}).make({
  init: () => ({}),
  update: ($) => $.model,
  view: (h) => {
    const { units: servers, tone, phone } = h.props;
    const coverage = reporting(pulseOf(servers, readingsOf(h.queries.readings)));
    const running = servers.filter(isRunning).length;
    if (phone)
      return h.span
        .class("shrink-0 whitespace-nowrap", tone !== null && "text-attention")
        .children(
          coverage === null ? h.span.class("sr-only").children("Running ") : null,
          coverage ?? `${running} / ${servers.length}`,
        );
    return coverage === null
      ? h.span
          .class(
            cn(
              "shrink-0 font-mono text-xs tabular-nums",
              tone === "danger"
                ? "text-destructive-foreground"
                : tone === "warn"
                  ? "text-warning-foreground"
                  : "text-muted-foreground",
            ),
          )
          .children(servers.length === 0 ? "" : `${running}/${servers.length}`)
      : h.span.class("shrink-0 text-xs text-muted-foreground tabular-nums").children(coverage);
  },
});
