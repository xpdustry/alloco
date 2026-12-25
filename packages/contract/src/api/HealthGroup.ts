import { HttpApiEndpoint, HttpApiError, HttpApiGroup } from "effect/http-api";
import * as Schema from "effect/Schema";

import { Cursor } from "../Events.ts";
import { Authentication } from "./Authentication.ts";
import { SharedRefusals } from "./Endpoints.ts";

export const Liveness = Schema.Struct({
  status: Schema.Literal("ok"),
  version: Schema.String,
  buildId: Schema.String.annotate({
    description:
      "Build ID of the running server. Panel clients on a different build should reload.",
  }),
}).annotate({ identifier: "Liveness", description: "Process liveness response." });

export const ReadinessCheck = Schema.Struct({
  name: Schema.Literals(["store", "engine", "gateway"]),
  ready: Schema.Boolean,
  detail: Schema.String.annotate({
    description:
      "Summary dependency state without version numbers, paths, or error text. Full diagnostics require `node.read` via Node Health.",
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
  description:
    "Node readiness confirmation: database is readable, container runtime is reachable, and any managed gateway has loaded configuration.",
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
      "True when the container runtime or gateway is down, or a node health check is degraded. Detailed findings require `node.read` via Node Health.",
  }),
  headroom: Schema.Struct({
    cpuMillis: Headroom,
    memoryMiB: Headroom,
    diskMiB: Headroom,
  }).annotate({
    description:
      "Approximate remaining node capacity, rounded down to doubling buckets (CPU: 250, 500, 1000… millicores; memory: 256, 512, 1024… MiB; disk: 1024, 2048, 4096… MiB; 0 below the first step). `null` if currently unknown. Organisation budgets may impose lower limits.",
  }),
  checkedAt: Schema.NullOr(Schema.DateTimeUtcFromString).annotate({
    description: "Timestamp of the last node health check run, or `null` before the first run.",
  }),
  observedAt: Schema.DateTimeUtcFromString,
}).annotate({
  identifier: "NodeStatus",
  description:
    "Node availability and coarse capacity summary as of `observedAt`, omitting paths, diagnostics, fixes, and organisation data. Accessible to any authenticated member with any role on any scope of this node; tokens are limited to their owner's access (returns 403 otherwise).",
});
export type NodeStatus = typeof NodeStatus.Type;

export const NodeStatusSnapshot = Schema.Struct({
  cursor: Cursor,
  status: NodeStatus,
}).annotate({ identifier: "NodeStatusSnapshot" });

export class HealthGroup extends HttpApiGroup.make("health")
  .add(HttpApiEndpoint.get("live", "/live", { success: Liveness }))
  .add(HttpApiEndpoint.get("ready", "/ready", { success: Readiness, error: NotReady }))
  .add(
    HttpApiEndpoint.get("nodeStatus", "/node/status", {
      success: NodeStatusSnapshot,
      error: SharedRefusals,
    }).middleware(Authentication),
  ) {}
