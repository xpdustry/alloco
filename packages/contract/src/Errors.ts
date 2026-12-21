/**
 * RFC 9457 wire errors. Domain zones fail with `Schema.TaggedError`, and `api/` maps them onto
 * these problems. Clients discriminate on `type`, so generated types keep `type` and extension fields required.
 */
import { HttpApiError } from "effect/http-api";
import * as Schema from "effect/Schema";

import { MissingRight } from "./Access.ts";
import * as Ids from "./Ids.ts";

const TYPE_BASE = "https://alloco.dev/problems";

export class Unauthenticated extends HttpApiError.Problem<Unauthenticated>()("Unauthenticated", {
  type: `${TYPE_BASE}/unauthenticated`,
  status: 401,
  title: "Sign in or use a valid token",
}) {}

export class Forbidden extends HttpApiError.Problem<Forbidden>()(
  "Forbidden",
  { type: `${TYPE_BASE}/forbidden`, status: 403, title: "Permission denied" },
  {
    missing: Schema.Array(MissingRight),
    extendUrl: Schema.String.pipe(Schema.optionalKey).annotate({
      description:
        "If the owner has the permissions listed in `missing`, this link lets them review and approve adding those permissions to the token. Absolute when the node knows its public address.",
    }),
  },
) {}

export class NotFound extends HttpApiError.Problem<NotFound>()(
  "NotFound",
  { type: `${TYPE_BASE}/not-found`, status: 404, title: "Resource not found" },
  { id: Schema.String },
) {}

export const ConflictCode = Schema.Literals([
  "already_exists",
  "backup_destination_invalid",
  "backup_in_use",
  "backup_limit",
  "backup_unavailable",
  "bootstrap_completed",
  "budget_exceeded",
  "build_busy",
  "builds_disabled",
  "built_in_role",
  "cap_below_usage",
  "compression_stopped",
  "compression_unconfirmed",
  "console_not_attached",
  "console_write_failed",
  "disk_limit_exceeded",
  "exec_limit",
  "forward_limit",
  "hostname_taken",
  "image_unresolved",
  "integration_in_use",
  "key_patch_conflict",
  "last_node_admin",
  "managed_file_conflict",
  "name_taken",
  "node_disk_full",
  "operation_not_recoverable",
  "operation_not_stoppable",
  "organisation_not_empty",
  "port_exists",
  "port_live",
  "port_range_in_use",
  "port_range_overlap",
  "port_unavailable",
  "project_not_empty",
  "recipe_in_use",
  "recipe_not_allowed",
  "registry_taken",
  "restore_refused",
  "role_in_use",
  "slug_taken",
  "stale_revision",
  "start_safety_failed",
  "subnet_exhausted",
  "unit_not_running",
  "unit_not_startable",
  "unit_not_waiting",
  "update_in_progress",
  "update_unavailable",
  "update_unsupported",
  "upload_in_progress",
  "upload_rejected",
  "volume_has_backups",
  "volume_changed",
  "volume_in_use",
  "volume_unmeasurable",
]).annotate({
  identifier: "ConflictCode",
  description:
    "Reason for a conflict. For `stale_revision`, read the latest value before retrying. `budget_exceeded` and `disk_limit_exceeded` include `capacity`. `image_unresolved`: the image's registry did not give its digest, so nothing was changed.",
});
export type ConflictCode = typeof ConflictCode.Type;

export const ValidationCode = Schema.Literals([
  "dependency_cycle",
  "files_command_failed",
  "invalid_exec",
  "invalid_expiry",
  "invalid_backup_policy",
  "invalid_build_args",
  "invalid_build_source",
  "invalid_dependency",
  "invalid_domain",
  "invalid_integration",
  "invalid_limits",
  "invalid_node_settings",
  "invalid_recipe",
  "invalid_role",
  "invalid_share",
  "invalid_token_grants",
  "invalid_unit",
  "invalid_variable_edit",
  "invalid_volume",
  "key_patch_error",
  "length_required",
  "managed_file_too_large",
  "path_refused",
  "template_error",
  "version_required",
]).annotate({ identifier: "ValidationCode" });
export type ValidationCode = typeof ValidationCode.Type;

const Amount = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

export const Capacity = Schema.Struct({
  resource: Schema.Literals(["cpu", "memory", "disk", "inodes"]),
  volumeId: Schema.optionalKey(Ids.VolumeId),
  requested: Amount,
  available: Amount,
  limit: Amount,
}).annotate({
  identifier: "Capacity",
  description:
    "One shortfall: CPU in millicores, memory and disk in bytes, inodes in entries. Without `volumeId` the limit is the organisation's budget; with it, that volume's cap, and `requested` what the volume would hold.",
});
export type Capacity = typeof Capacity.Type;

export class Conflict extends HttpApiError.Problem<Conflict>()(
  "Conflict",
  {
    type: `${TYPE_BASE}/conflict`,
    status: 409,
    title: "Request conflicts with the current state",
  },
  {
    code: ConflictCode,
    detail: Schema.String,
    capacity: Capacity.pipe(Schema.Array, Schema.optionalKey),
    backups: Amount.pipe(Schema.optionalKey).annotate({
      description: "With `volume_has_backups`: how many backups deleting the volume would delete.",
    }),
    entries: Amount.pipe(Schema.optionalKey).annotate({
      description:
        "Number of items an archive would replace. Returned with `already_exists`. Send `replace: true` to confirm replacement.",
    }),
  },
) {}

export class Busy extends HttpApiError.Problem<Busy>()(
  "Busy",
  {
    type: `${TYPE_BASE}/busy`,
    status: 409,
    title: "Resource busy",
  },
  {
    locks: Schema.Array(Schema.String),
    operations: Schema.Array(Ids.OperationId).pipe(Schema.optionalKey).annotate({
      description: "Operations using these resources. Check their status before retrying.",
    }),
  },
) {}

export class ValidationProblem extends HttpApiError.Problem<ValidationProblem>()(
  "ValidationProblem",
  {
    type: `${TYPE_BASE}/validation`,
    status: 422,
    title: "Invalid request values",
  },
  {
    code: ValidationCode,
    detail: Schema.String,
    pointer: Schema.String.pipe(Schema.optionalKey).annotate({
      description:
        "JSON Pointer (RFC 6901) to the refused field of the request body, such as `/routes/2/path`, when one field is at fault.",
    }),
  },
) {}

export class PayloadTooLarge extends HttpApiError.Problem<PayloadTooLarge>()(
  "PayloadTooLarge",
  {
    type: `${TYPE_BASE}/payload-too-large`,
    status: 413,
    title: "Request body too large",
  },
  {
    detail: Schema.String,
    limitBytes: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).annotate({
      description: "The most this request may carry, in bytes.",
    }),
  },
) {}

/** A `Range` that starts past the end of the file; `Content-Range` still gives its size. */
export class RangeNotSatisfiable extends HttpApiError.Problem<RangeNotSatisfiable>()(
  "RangeNotSatisfiable",
  {
    type: `${TYPE_BASE}/range-not-satisfiable`,
    status: 416,
    title: "Range not satisfiable",
  },
) {}

export class TooManyRequests extends HttpApiError.Problem<TooManyRequests>()(
  "TooManyRequests",
  {
    type: `${TYPE_BASE}/too-many-requests`,
    status: 429,
    title: "Too many failed attempts",
  },
  {
    retryAfterSeconds: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).annotate({
      description: "Also sent as the `Retry-After` header.",
    }),
  },
) {}

export class EngineOffline extends HttpApiError.Problem<EngineOffline>()("EngineOffline", {
  type: `${TYPE_BASE}/engine-offline`,
  status: 503,
  title: "Docker is unavailable",
}) {}

export class Unavailable extends HttpApiError.Problem<Unavailable>()(
  "Unavailable",
  {
    type: `${TYPE_BASE}/unavailable`,
    status: 503,
    title: "Service unavailable",
  },
  {
    service: Schema.Literals(["gateway", "backup_store", "updater", "node"]),
    detail: Schema.String.pipe(Schema.optionalKey).annotate({
      description:
        "Why the service refused, when alloco knows: a system backup's failure, or what stopped an update check or start. `node`: alloco is finishing a restart or update, which may still roll back, so it takes no changes until it settles; retry after `Retry-After` seconds.",
    }),
  },
) {}
