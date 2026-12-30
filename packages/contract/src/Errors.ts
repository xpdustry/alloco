/**
 * RFC 9457 wire errors returned by `/api` endpoints.
 * Clients discriminate on `type`, so `type` and extension fields stay required in generated types.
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
        "Link for the token owner to grant `missing` permissions, when the owner has them.",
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
  "console_command_too_long",
  "console_write_failed",
  "disk_limit_exceeded",
  "exec_limit",
  "hostname_taken",
  "image_unresolved",
  "integration_in_use",
  "invite_pending",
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
  "volume_incomplete",
  "volume_in_use",
  "volume_unmeasurable",
]).annotate({
  identifier: "ConflictCode",
  description:
    "`stale_revision`: refetch before retrying. `budget_exceeded`/`disk_limit_exceeded`: see `capacity`. `image_unresolved`: registry returned no digest.",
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
  "wrong_master_key",
  "wrong_password",
]).annotate({
  identifier: "ValidationCode",
});
export type ValidationCode = typeof ValidationCode.Type;

const Amount = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

export const Capacity = Schema.Struct({
  resource: Schema.Literals(["cpu", "memory", "disk", "inodes"]),
  volumeId: Schema.optionalKey(Ids.VolumeId),
  volumeName: Schema.optionalKey(Schema.String),
  requested: Amount,
  available: Amount,
  limit: Amount,
}).annotate({
  identifier: "Capacity",
  description:
    "Units: CPU millicores, memory/disk bytes, inodes count. Without `volumeId`, `limit` is the org budget; with `volumeId`, the volume cap.",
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
      description: "Backup count returned with `volume_has_backups`.",
    }),
    entries: Amount.pipe(Schema.optionalKey).annotate({
      description:
        "Existing items returned with `already_exists`; pass `replace: true` to overwrite.",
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
      description: "Operations holding these resources.",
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
      description: "RFC 6901 JSON Pointer to the rejected field.",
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
    limitBytes: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  },
) {}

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
  title: "Container runtime is unavailable",
}) {}

export class Unavailable extends HttpApiError.Problem<Unavailable>()(
  "Unavailable",
  {
    type: `${TYPE_BASE}/unavailable`,
    status: 503,
    title: "Service unavailable",
  },
  {
    service: Schema.Literals([
      "gateway",
      "backup_store",
      "updater",
      "node",
      "disk",
      "engine",
      "container",
    ]),
    detail: Schema.String.pipe(Schema.optionalKey).annotate({
      description:
        "`node`: update/restart settling (retry after `Retry-After`). `disk`: data disk failed (do not retry). `engine`: re-scanning volumes (retry shortly).",
    }),
  },
) {}

/** What any call behind `Authentication` may answer. */
export const SharedRefusals = [
  Unauthenticated,
  Forbidden,
  NotFound,
  Conflict,
  Busy,
  ValidationProblem,
  // Before any endpoint runs: the data disk failed, or an update still settles.
  Unavailable,
] as const;
