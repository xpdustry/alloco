/**
 * Health routes. Unauthenticated: `/v1/healthz` (process liveness) and `/v1/readyz` (node
 * readiness, used by the updater, installer and container `HEALTHCHECK`), which names each
 * dependency's state and nothing else. For a member of the node: `/v1/node/status`, its
 * availability and rough headroom with nothing of its diagnostics.
 */
import { HttpApiEndpoint, HttpApiError, HttpApiGroup } from "effect/http-api";
import * as Schema from "effect/Schema";

import { EngineOffline } from "../Errors.ts";
import { Cursor } from "../Events.ts";
import { Authentication } from "./Authentication.ts";
import { Refusals } from "./Endpoints.ts";

export const Healthz = Schema.Struct({
  status: Schema.Literal("ok"),
  version: Schema.String,
  /** Build ID of the running server; a panel loaded from another build reloads. */
  buildId: Schema.String,
}).annotate({ identifier: "Healthz", description: "The node's process answers: liveness only." });

export const ReadinessCheck = Schema.Struct({
  name: Schema.Literals(["store", "engine", "gateway"]),
  ready: Schema.Boolean,
  detail: Schema.String.annotate({
    description:
      "The state the dependency is in. It carries no version, revision, count or error text: those are Node Health's, for whoever holds `node.read`.",
  }),
}).annotate({ identifier: "ReadinessCheck" });
export type ReadinessCheck = typeof ReadinessCheck.Type;

const readinessFields = {
  version: Schema.String,
  buildId: Schema.String,
  checks: Schema.Array(ReadinessCheck),
  observedAt: Schema.DateTimeUtcFromString,
};

export const Readiness = Schema.Struct({
  status: Schema.Literal("ready"),
  ...readinessFields,
}).annotate({
  identifier: "Readiness",
  description: "The store reads, the engine answers, and a managed gateway took a config.",
});
export type Readiness = typeof Readiness.Type;

export class NotReady extends HttpApiError.Problem<NotReady>()(
  "NotReady",
  {
    type: "https://alloco.dev/problems/not-ready",
    status: 503,
    title: "Node not ready",
  },
  readinessFields,
) {}

const Headroom = Schema.NullOr(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)));

const NodeStatus = Schema.Struct({
  engineUp: Schema.Boolean,
  gatewayUp: Schema.Boolean,
  degraded: Schema.Boolean.annotate({
    description:
      "The engine or gateway is down, or a node check found a fault. What it found is Node Health's to say, to whoever holds `node.read`.",
  }),
  headroom: Schema.Struct({
    cpuMillis: Headroom,
    memoryMiB: Headroom,
    diskMiB: Headroom,
  }).annotate({
    description:
      "About what the node can still take: its CPU and memory less the limits of every server meant to run, and the disk space a new backup, upload or build may claim. Each amount is rounded down to a doubling step: 250, 500, 1000, 2000… millicores; 256, 512, 1024… MiB of memory; 1024, 2048, 4096… MiB of disk; and 0 below the first step. `null` where the node cannot tell right now. An organisation's budget may allow less.",
  }),
  checkedAt: Schema.NullOr(Schema.DateTimeUtcFromString).annotate({
    description: "When the node's checks last ran; `null` before their first run.",
  }),
  observedAt: Schema.DateTimeUtcFromString,
}).annotate({
  identifier: "NodeStatus",
  description:
    "Whether the node can run things and about how much room it has, as of `observedAt`. Names no path, finding, fix or organisation. For anyone who holds a role anywhere on the node, and a token granted anything within what its owner holds; anyone else signed in is refused (403).",
});
export type NodeStatus = typeof NodeStatus.Type;

export const NodeStatusSnapshot = Schema.Struct({
  cursor: Cursor,
  status: NodeStatus,
}).annotate({ identifier: "NodeStatusSnapshot" });

export class HealthGroup extends HttpApiGroup.make("health")
  .add(HttpApiEndpoint.get("healthz", "/healthz", { success: Healthz, error: EngineOffline }))
  .add(HttpApiEndpoint.get("readyz", "/readyz", { success: Readiness, error: NotReady }))
  .add(
    HttpApiEndpoint.get("nodeStatus", "/node/status", {
      success: NodeStatusSnapshot,
      error: Refusals,
    }).middleware(Authentication),
  ) {}
