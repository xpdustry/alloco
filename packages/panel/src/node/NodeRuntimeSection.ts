import type { System } from "@alloco/contract";
import * as Schema from "effect/Schema";
import { Html } from "effect/ui/html";

import { GetSystem } from "../access/accountOrgNodeApi.ts";
import { StatusDot } from "../ui/Badge.ts";
import { CopyValue } from "../ui/CopyValue.ts";
import { DataSize } from "../ui/DataSize.ts";
import { ValueRow } from "../ui/FormRows.ts";
import { ReadState } from "../ui/ReadState.ts";
import { RelativeTime } from "../ui/RelativeTime.ts";
import { TitledGroup } from "../ui/TitledGroup.ts";

const CONTAINER = {
  running: { label: "Running", tone: "ok" },
  stopped: { label: "Stopped", tone: "danger" },
  paused: { label: "Paused", tone: "warn" },
  restarting: { label: "Restarting", tone: "warn" },
  missing: { label: "Not created", tone: "warn" },
  engine_offline: { label: "Engine offline", tone: "danger" },
  unmanaged: { label: "Unmanaged", tone: "idle" },
} as const satisfies Record<System.SystemStatus["gateway"]["container"]["state"], object>;

const SPANS = [
  ["d", 86_400],
  ["h", 3600],
  ["min", 60],
] as const;

const uptimeText = (seconds: number) => {
  const parts = SPANS.map(([unit, size], index) => {
    const above = SPANS[index - 1]?.[1];
    return { unit, count: Math.floor((above === undefined ? seconds : seconds % above) / size) };
  });
  const first = parts.findIndex(({ count }) => count > 0);
  return first === -1
    ? "Under a minute"
    : parts
        .slice(first, first + 2)
        .map(({ unit, count }) => `${count} ${unit}`)
        .join(" ");
};

/** The name and the start of the digest tell an image from another. Copying gives all of it. */
const shortImage = (image: string) => {
  const [name = image, digest] = image.slice(image.lastIndexOf("/") + 1).split("@sha256:");
  return digest === undefined ? name : `${name}@${digest.slice(0, 12)}`;
};

export const NodeRuntimeSection = Html.component({
  name: "NodeRuntimeSection",
  model: Schema.Struct({}),
  message: Schema.Never,
  queries: { system: { query: GetSystem, args: () => ({}) } },
}).make({
  init: () => ({}),
  update: ($) => $.model,
  view: (h) =>
    TitledGroup(h, {
      id: h.id("runtime"),
      icon: "pulse",
      title: "Runtime",
      children: ReadState(h, {
        result: h.queries.system,
        what: "the runtime status",
        className: "p-4",
        children: ({ startedAt, uptimeSeconds, gateway: { container }, lastBackup }) => {
          const { label, tone } = CONTAINER[container.state];
          return [
            ValueRow(h, {
              key: "uptime",
              label: "Uptime",
              description: [
                "Alloco started ",
                RelativeTime(h, { key: "started", props: { at: startedAt } }),
              ],
              children: [h.span.class("text-sm tabular-nums").children(uptimeText(uptimeSeconds))],
            }),
            ValueRow(h, {
              key: "container",
              label: "Gateway container",
              description:
                container.startedAt === null
                  ? undefined
                  : [
                      "Gateway started ",
                      RelativeTime(h, { key: "gateway", props: { at: container.startedAt } }),
                    ],
              children: [
                h.span
                  .class("inline-flex items-center gap-1.5 text-sm")
                  .children(StatusDot(h, tone), label),
              ],
            }),
            ValueRow(h, {
              key: "image",
              label: "Gateway image",
              children: [
                container.image === null
                  ? h.span.class("text-sm text-muted-foreground").children("None")
                  : CopyValue(h, {
                      key: "image",
                      props: {
                        text: container.image,
                        shown: shortImage(container.image),
                        what: "Gateway image",
                      },
                    }),
              ],
            }),
            ValueRow(h, {
              key: "backup",
              label: "Last backup",
              children: [
                lastBackup === null
                  ? h.span.class("text-sm text-warning-foreground").children("Never")
                  : h.span
                      .class("flex flex-wrap gap-x-2 text-sm")
                      .children(
                        RelativeTime(h, { key: "backup", props: { at: lastBackup.createdAt } }),
                        DataSize(h, { key: "size", bytes: lastBackup.sizeBytes }),
                      ),
              ],
            }),
          ];
        },
      }),
    }),
});
