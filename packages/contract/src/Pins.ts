/** Wire schemas for what a person pinned in the panel: projects, and files of a server. */
import * as Schema from "effect/Schema";

import { Cursor } from "./Events.ts";
import { FilePath } from "./Files.ts";
import * as Ids from "./Ids.ts";

export const PinnedFile = Schema.Struct({ unitId: Ids.UnitId, path: FilePath }).annotate({
  identifier: "PinnedFile",
});

export const PinList = Schema.Struct({
  cursor: Cursor,
  projects: Schema.Array(Ids.ProjectId),
  files: Schema.Array(PinnedFile),
}).annotate({
  identifier: "PinList",
  description: "A person's own pins, in the order they pinned them.",
});
export type PinList = typeof PinList.Type;

export const PinUpdate = Schema.Struct({
  pin: Schema.Union([Schema.Struct({ projectId: Ids.ProjectId }), PinnedFile]),
  pinned: Schema.Boolean.annotate({ description: "`false` unpins it." }),
}).annotate({ identifier: "PinUpdate" });
export type PinUpdate = typeof PinUpdate.Type;
