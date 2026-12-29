import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

import type { FailpointTriggered } from "./StoreErrors.ts";

export type Point = "beforeCommit" | "beforeCommitFinish" | "sqliteFull" | "afterCommit";

/** Where a test makes a commit fail or stop. It does nothing on a node. */
export const Failpoints = Context.Reference<
  (point: Point) => Effect.Effect<void, FailpointTriggered>
>("alloco/store/Failpoints", { defaultValue: () => () => Effect.void });
