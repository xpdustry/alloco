/**
 * Unauthenticated health routes: `/v1/healthz` (process liveness) and `/v1/readyz` (full node
 * readiness, used by the updater, installer, container `HEALTHCHECK`, and Node Health).
 */
import { HttpApiEndpoint, HttpApiError, HttpApiGroup } from "effect/http-api";
import * as Schema from "effect/Schema";

import { EngineOffline } from "../Errors.ts";

export const Healthz = Schema.Struct({
  status: Schema.Literal("ok"),
  version: Schema.String,
  /** Build ID of the running server; a panel loaded from another build reloads. */
  buildId: Schema.String,
}).annotate({ identifier: "Healthz", description: "The node's process answers: liveness only." });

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

export class HealthGroup extends HttpApiGroup.make("health")
  .add(HttpApiEndpoint.get("healthz", "/healthz", { success: Healthz, error: EngineOffline }))
  .add(HttpApiEndpoint.get("readyz", "/readyz", { success: Readiness, error: NotReady })) {}
