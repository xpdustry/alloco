import { Bytes, type Catalog } from "@alloco/contract";
import type { Html } from "effect/ui/html";

import { DataSize } from "../ui/DataSize.ts";
import { ClearBuildCacheButton } from "./ClearBuildCacheButton.ts";
import { VolumeLinks } from "./HealthVolumes.ts";

const USES = [
  { key: "volumeBytes", label: "Volumes", tint: "bg-chart-2" },
  { key: "otherBytes", label: "Other files", tint: "bg-chart-1" },
  { key: "imageBytes", label: "Images", tint: "bg-chart-5" },
  { key: "buildCacheBytes", label: "Build cache", tint: "bg-chart-4" },
  { key: "backupBytes", label: "Backups", tint: "bg-chart-3" },
] as const;

export const HealthStorage = <M>(h: Html.H<M>, storage: Catalog.HealthStorage) => {
  const uses = USES.flatMap((use) => {
    const bytes = storage[use.key] ?? 0;
    return bytes === 0 ? [] : [{ ...use, bytes }];
  });
  return h.div.class("flex min-w-0 flex-col gap-2 text-xs text-muted-foreground").children(
    h.div
      .class("flex h-1.5 gap-px overflow-hidden rounded-full bg-muted")
      .attr("aria-hidden", "true")
      .children(
        uses.map(({ key, tint, bytes }) =>
          h.span
            .key(key)
            .class(tint)
            .style({ width: `${(bytes / storage.totalBytes) * 100}%` }),
        ),
      ),
    h.ul
      .class("flex flex-wrap gap-x-4 gap-y-1")
      .attr("aria-label", "What uses this disk")
      .children(
        uses.map(({ key, label, tint, bytes }) =>
          h.li
            .key(key)
            .class("flex items-center gap-1.5")
            .children(
              h.span.class("size-2 rounded-full", tint).attr("aria-hidden", "true"),
              `${label} `,
              h.span
                .class("font-medium text-foreground tabular-nums")
                .children(Bytes.format(bytes)),
            ),
        ),
        storage.otherBytes === null ? h.li.key("rest").children("Some sizes are not known") : null,
      ),
    ClearBuildCacheButton(h, { key: "cache", props: { bytes: storage.buildCacheBytes ?? 0 } }),
    h.ul
      .class("divide-y divide-border/60")
      .attr("aria-label", "Largest volumes")
      .children(
        storage.largestVolumes.map(({ volume, bytes }) =>
          h.li
            .key(volume.id)
            .class("grid grid-cols-label-value items-baseline gap-x-4 py-2")
            .children(
              VolumeLinks(h, volume),
              DataSize(h, { key: `size-${volume.id}`, props: { bytes } }),
            ),
        ),
      ),
  );
};
