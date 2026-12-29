/**
 * The labels of containerd's restart monitor (`core/runtime/restart/restart.go`), which starts a
 * container again within 10 seconds of its end, after a reboot too, whether or not alloco runs.
 */
import * as Effect from "effect/Effect";

import type { Labels } from "../Labels.ts";
import type { RestartPolicy } from "../SelfObjects.ts";
import { Containers } from "./ContainerdMessages.ts";
import { aboutContainer, type Connection } from "./Grpc.ts";

const STATUS = "containerd.io/restart.status";
const POLICY = "containerd.io/restart.policy";
const LOG_URI = "containerd.io/restart.loguri";
const COUNT = "containerd.io/restart.count";

/** containerd drops a label whose value is empty. */
export const DROPPED = "";
export const WATCHED = { [STATUS]: "running", [COUNT]: DROPPED };
export const UNWATCHED = { [STATUS]: DROPPED };

export const labelsFor = (logPath: string, policy: RestartPolicy) => ({
  [POLICY]: policy === "always" ? "always" : DROPPED,
  [LOG_URI]: `file://${logPath}`,
});

export const isWatched = (labels: Labels) => labels[STATUS] === "running";
export const policyOf = (labels: Labels): RestartPolicy =>
  labels[POLICY] === "always" ? "always" : "no";
export const countOf = (labels: Labels) => Number(labels[COUNT] ?? 0);

export const relabel = (
  { call }: Pick<Connection, "call">,
  operation: string,
  id: string,
  labels: Labels,
) =>
  Effect.asVoid(
    call(
      Containers.Update,
      {
        container: { id, labels },
        update_mask: { paths: Object.keys(labels).map((label) => `labels.${label}`) },
      },
      aboutContainer(operation, id),
    ),
  );
