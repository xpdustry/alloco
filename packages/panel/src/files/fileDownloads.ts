import { Ids } from "@alloco/contract";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Command, Component } from "effect/ui";

import { nameOf } from "./filePaths.ts";

const hrefOf = (unitId: Ids.UnitId, route: "download" | "media", path: string) =>
  `/api/units/${encodeURIComponent(unitId)}/files/${route}?${new URLSearchParams({ path })}`;

export const mediaHref = (unitId: Ids.UnitId, path: string) => hrefOf(unitId, "media", path);

const downloadHref = (unitId: Ids.UnitId, path: string) => hrefOf(unitId, "download", path);

/** Chromium silently drops what a page starts past ten downloads in a second. */
const BURST = 10;
const BURST_PAUSE = "1200 millis";

const startDownload = (unitId: Ids.UnitId, path: string) =>
  Effect.sync(() => {
    const link = document.createElement("a");
    link.href = downloadHref(unitId, path);
    link.download = nameOf(path);
    link.click();
  });

export const DownloadFiles = Command.make(
  "DownloadFiles",
  { args: { unitId: Ids.UnitId, paths: Schema.Array(Schema.String) }, mode: "queue" },
  ({ unitId, paths }) =>
    Effect.forEach(
      paths,
      (path, index) =>
        startDownload(unitId, path).pipe(
          Effect.delay(index > 0 && index % BURST === 0 ? BURST_PAUSE : 0),
        ),
      { concurrency: 1, discard: true },
    ).pipe(Effect.andThen(Effect.sleep(BURST_PAUSE)), Effect.as(Component.noop)),
);
