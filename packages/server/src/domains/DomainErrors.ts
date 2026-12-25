import * as Schema from "effect/Schema";

/** Caddy admin unix socket failed to respond (missing, refused, reset, or timed out). */
export class CaddyOffline extends Schema.TaggedError<CaddyOffline>()("CaddyOffline", {
  operation: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message() {
    const why = typeof this.cause === "string" ? `: ${this.cause}` : "";
    return `the gateway's admin socket did not answer during ${this.operation}${why}`;
  }
}

/** Caddy rejected the config with 4xx; the previous config remains active. */
export class CaddyRejected extends Schema.TaggedError<CaddyRejected>()("CaddyRejected", {
  operation: Schema.String,
  status: Schema.Int,
  detail: Schema.String,
}) {}

/** Caddy 5xx, oversized response, or invalid JSON response. */
export class CaddyError extends Schema.TaggedError<CaddyError>()("CaddyError", {
  operation: Schema.String,
  status: Schema.optionalKey(Schema.Int),
  detail: Schema.String,
}) {}

/** Failed to fetch or validate Cloudflare's published CIDR lists. */
export class CloudflareFetchError extends Schema.TaggedError<CloudflareFetchError>()(
  "CloudflareFetchError",
  { url: Schema.String, detail: Schema.String },
) {}

/** A Cloudflare API call failed: refused (`status`), unreachable, timed out, or answered unreadably. */
export class CloudflareDnsError extends Schema.TaggedError<CloudflareDnsError>()(
  "CloudflareDnsError",
  { operation: Schema.String, status: Schema.optionalKey(Schema.Int), detail: Schema.String },
) {}

export type CaddyFailure = CaddyOffline | CaddyRejected | CaddyError;

/** Failed to converge the managed gateway container to the node's spec. */
export class GatewayRuntimeFailed extends Schema.TaggedError<GatewayRuntimeFailed>()(
  "GatewayRuntimeFailed",
  { detail: Schema.String },
) {}
