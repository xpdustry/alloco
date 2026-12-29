import * as Schema from "effect/Schema";

import { Cursor } from "./Events.ts";
import * as Ids from "./Ids.ts";
import { FilePath } from "./Scalars.ts";

const PinnedFile = Schema.Struct({ unitId: Ids.UnitId, path: FilePath }).annotate({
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
});

export const PinUpdate = Schema.Struct({
  pin: Schema.Union([Schema.Struct({ projectId: Ids.ProjectId }), PinnedFile]),
  pinned: Schema.Boolean,
}).annotate({ identifier: "PinUpdate" });
export type PinUpdate = typeof PinUpdate.Type;
