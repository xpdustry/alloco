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
        "Sent to a token denied what its owner may do: the page where the owner adds what `missing` names to the token. Absolute when the node knows its public address.",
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
  "console_not_attached",
  "console_write_failed",
  "disk_limit_exceeded",
  "hostname_taken",
  "image_unresolved",
  "integration_in_use",
  "key_patch_conflict",
  "last_node_admin",
  "managed_file_conflict",
  "name_taken",
  "node_disk_full",
  "operation_not_recoverable",
  "organisation_not_empty",
  "port_exists",
  "port_live",
  "port_range_in_use",
  "port_range_overlap",
  "port_unavailable",
  "project_not_empty",
  "recipe_in_use",
  "recipe_not_allowed",
  "restore_refused",
  "role_in_use",
  "slug_taken",
  "stale_revision",
  "start_safety_failed",
  "subnet_exhausted",
  "unit_not_startable",
  "unit_not_waiting",
  "update_in_progress",
  "update_unavailable",
  "update_unsupported",
  "upload_rejected",
  "volume_has_backups",
  "volume_in_use",
  "volume_unmeasurable",
]).annotate({
  identifier: "ConflictCode",
  description:
    "Reason for a conflict. For `stale_revision`, read the latest value before retrying. `budget_exceeded` and `disk_limit_exceeded` include `capacity`. `image_unresolved`: the image's registry did not give its digest, so nothing was changed.",
});
export type ConflictCode = typeof ConflictCode.Type;

export const ValidationCode = Schema.Literals([
  "cpu_limit_exceeds_pins",
  "cpu_pin_out_of_range",
  "dependency_cycle",
  "files_command_failed",
  "invalid_backup_policy",
  "invalid_build_source",
  "invalid_dependency",
  "invalid_domain",
  "invalid_integration",
  "invalid_limits",
  "invalid_recipe",
  "invalid_share",
  "invalid_unit",
  "invalid_variable_edit",
  "invalid_volume",
  "key_patch_error",
  "managed_file_too_large",
  "path_refused",
  "template_error",
  "version_required",
]).annotate({
  identifier: "ValidationCode",
  description:
    "`cpu_pin_out_of_range`: a pinned core is not one the node offers; `cpu_limit_exceeds_pins`: the CPU limit is more than 1000 millicores per pinned core. Both come with `cores`.",
});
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

export const CorePinsIssue = Schema.Struct({
  count: Schema.Int.annotate({ description: "How many logical cores the node offers to pin to." }),
  usable: Schema.String.annotate({
    description: "The cores the node offers to pin to, as a cpulist (`0-1,3`); IDs may skip.",
  }),
  outOfRange: Schema.Array(Schema.Int).annotate({
    description: "The pinned cores the node does not have.",
  }),
  pinned: Schema.Int.annotate({ description: "How many cores the request pins." }),
  cpuMillis: Schema.Int.annotate({ description: "The CPU limit the pins are weighed against." }),
}).annotate({
  identifier: "CorePinsIssue",
  description: "What a refused core pinning asked for, against the node's cores.",
});
export type CorePinsIssue = typeof CorePinsIssue.Type;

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
    cores: CorePinsIssue.pipe(Schema.optionalKey),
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
    service: Schema.Literals(["gateway", "backup_store", "updater"]),
    detail: Schema.String.pipe(Schema.optionalKey).annotate({
      description:
        "Why the service refused, when alloco knows: a system backup's failure, or what stopped an update check or start.",
    }),
  },
) {}
