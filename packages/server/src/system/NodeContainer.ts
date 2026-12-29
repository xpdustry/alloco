/** The node's own place on the host, which the installation's `Engine` does not show. */
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type { UpdateRecord } from "./UpdateRecord.ts";

export interface NodeContainer {
  readonly id: string;
  readonly name: string;
  readonly restartPolicy: string;
  /** Whether containerd starts it again when it ends. */
  readonly watched: boolean;
}

interface Shape {
  /** The container the node runs in, if it runs in one. */
  readonly container: Effect.Effect<Option.Option<NodeContainer>, string>;
  /** The host directory with containerd's images and root filesystems. */
  readonly storageDir: Effect.Effect<Option.Option<string>>;
  readonly lastUpdate: Effect.Effect<Option.Option<UpdateRecord>, string>;
}

/** Default `NodeSelf` for runs outside an installed container (such as tests). */
export const NodeSelf = Context.Reference<Shape>("alloco/system/NodeSelf", {
  defaultValue: () => ({
    container: Effect.succeedNone,
    storageDir: Effect.succeedNone,
    lastUpdate: Effect.succeedNone,
  }),
});

/** The host's command for this installation, as a shell takes it. */
export const HostCommand = Context.Reference<string>("alloco/system/HostCommand", {
  defaultValue: () => "alloco",
});
