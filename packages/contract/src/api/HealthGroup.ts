import { HttpApiError, HttpApiGroup } from "effect/http-api";
import * as Schema from "effect/Schema";

import { Cursor } from "../Events.ts";
import { Authentication } from "./Authentication.ts";
import { get } from "./Endpoints.ts";

export const Liveness = Schema.Struct({
  status: Schema.Literal("ok"),
  version: Schema.String,
  buildId: Schema.String,
}).annotate({ identifier: "Liveness" });

export const ReadinessCheck = Schema.Struct({
  name: Schema.Literals(["store", "engine", "gateway"]),
  ready: Schema.Boolean,
  detail: Schema.String,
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
      "True when runtime, gateway or a health check is degraded. Details need `node.read`.",
  }),
  headroom: Schema.Struct({
    cpuMillis: Headroom,
    memoryMiB: Headroom,
    diskMiB: Headroom,
  }).annotate({
    description:
      "Coarse remaining node capacity in doubling buckets (CPU: 250+ millicores; memory: 256+ MiB; disk: 1024+ MiB; 0 below first step; `null` if unknown).",
  }),
  checkedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  observedAt: Schema.DateTimeUtcFromString,
}).annotate({
  identifier: "NodeStatus",
  description: "Availability and coarse capacity for any authenticated node member.",
});
export type NodeStatus = typeof NodeStatus.Type;

export const NodeStatusSnapshot = Schema.Struct({
  cursor: Cursor,
  status: NodeStatus,
}).annotate({ identifier: "NodeStatusSnapshot" });

export class HealthGroup extends HttpApiGroup.make("health")
  .add(get("live", "/live", { success: Liveness }))
  .add(get("ready", "/ready", { success: Readiness, error: NotReady }))
  .add(
    get("nodeStatus", "/node/status", {
      success: NodeStatusSnapshot,
    }).middleware(Authentication),
  ) {}
