import * as Schema from "effect/Schema";

import { Cursor } from "./Events.ts";
import * as Ids from "./Ids.ts";
import { FilePath } from "./Scalars.ts";

export const PinnedFile = Schema.Struct({ unitId: Ids.UnitId, path: FilePath }).annotate({
  identifier: "PinnedFile",
});

export const Pinned = Schema.Struct({
  projects: Schema.Array(Ids.ProjectId),
  files: Schema.Array(PinnedFile),
}).annotate({ identifier: "Pinned" });

export const PinList = Schema.Struct({
  cursor: Cursor,
  ...Pinned.fields,
}).annotate({
  identifier: "PinList",
  description: "Caller's pinned projects and server files, in pinned order.",
});
export type PinList = typeof PinList.Type;

export const PinUpdate = Schema.Struct({
  pin: Schema.Union([Schema.Struct({ projectId: Ids.ProjectId }), PinnedFile]),
  pinned: Schema.Boolean.annotate({ description: "Set to `true` to pin or `false` to unpin." }),
}).annotate({ identifier: "PinUpdate" });
export type PinUpdate = typeof PinUpdate.Type;
