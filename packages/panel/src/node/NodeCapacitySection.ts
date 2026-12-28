import { Bytes } from "@alloco/contract";
import * as Schema from "effect/Schema";
import { Html } from "effect/ui/html";

import { GetNodeStatus } from "../access/accountOrgNodeApi.ts";
import { cores } from "../ui/format.ts";
import { Icon, type IconName } from "../ui/Icons.ts";
import { ReadState } from "../ui/ReadState.ts";
import { TitledGroup } from "../ui/TitledGroup.ts";

const roomLeft = (amount: number | null, format: (amount: number) => string, first: number) => {
  if (amount === null) return { value: "Unknown", note: "The node cannot tell right now." };
  return amount === 0
    ? { value: "Full", note: `Less than ${format(first)} left`, full: true }
    : { value: `${format(amount)}+`, note: "Still free" };
};

const mebibytes = (amount: number) => Bytes.format(amount * Bytes.MiB);
const millicores = (amount: number) => cores(amount / 1000);

const Room = <M>(
  h: Html.H<M>,
  icon: IconName,
  label: string,
  { value, note, full = false }: ReturnType<typeof roomLeft>,
) =>
  h.div
    .key(label)
    .class(
      "flex min-w-0 flex-col gap-1 px-4 py-3.5 not-last:border-b @lg/group:not-last:border-r @lg/group:not-last:border-b-0",
    )
    .children(
      h.dt
        .class("flex items-center gap-1.5 text-xs text-muted-foreground")
        .children(Icon(h, icon, "size-3.5"), label),
      h.dd
        .class("flex flex-wrap items-baseline justify-between gap-x-3 @lg/group:flex-col")
        .children(
          h.span
            .class("text-lg font-semibold", full ? "text-warning-foreground" : "tabular-nums")
            .children(value),
          h.span.class("text-xs text-muted-foreground").children(note),
        ),
    );

export const NodeCapacitySection = Html.component({
  name: "NodeCapacitySection",
  model: Schema.Struct({}),
  message: Schema.Never,
  queries: { status: { query: GetNodeStatus, args: () => ({}) } },
}).make({
  init: () => ({}),
  update: ($) => $.model,
  view: (h) =>
    TitledGroup(h, {
      id: h.id("capacity"),
      icon: "gauge",
      title: "Room for more servers",
      description:
        "CPU and memory left after the limits of every server set to run, and disk left for uploads, builds and backups.",
      children: ReadState(h, {
        result: h.queries.status,
        what: "the room left",
        className: "p-4",
        children: ({ status: { headroom } }) => [
          h.dl
            .class("grid @lg/group:grid-cols-3")
            .children(
              Room(h, "cpu", "CPU", roomLeft(headroom.cpuMillis, millicores, 250)),
              Room(h, "memory", "Memory", roomLeft(headroom.memoryMiB, mebibytes, 256)),
              Room(h, "storage", "Disk", roomLeft(headroom.diskMiB, mebibytes, 1024)),
            ),
        ],
      }),
    }),
});
