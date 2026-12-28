/**
 * RFC 9457 wire errors returned by `/v1` endpoints.
 * Clients discriminate on `type`, so `type` and extension fields stay required in generated types.
 */
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { HttpApiError } from "effect/http-api";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

import { MissingRight } from "./Access.ts";
import * as Ids from "./Ids.ts";
import * as Refusals from "./Refusals.ts";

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
  "console_command_too_long",
  "console_write_failed",
  "disk_limit_exceeded",
  "exec_limit",
  "forward_limit",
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
    "Machine-readable conflict reason. For `stale_revision`, refetch the latest resource before retrying. `budget_exceeded` and `disk_limit_exceeded` include `capacity`. `image_unresolved` means the image registry did not return a digest, so no changes were saved.",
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
  description:
    "Machine-readable validation error code explaining why the request values were rejected.",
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
    "Resource capacity shortfall. CPU is in millicores, memory and disk are in bytes, and inodes are entry counts. Without `volumeId`, `limit` is the organisation budget. With `volumeId`, `limit` is that volume's cap and `requested` is the resulting volume usage.",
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
      description:
        "Number of backups that deleting the volume would also delete. Returned with `volume_has_backups`.",
    }),
    entries: Amount.pipe(Schema.optionalKey).annotate({
      description:
        "Number of existing items an archive operation would overwrite. Returned with `already_exists`. Retry with `replace: true` to confirm.",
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
        "RFC 6901 JSON Pointer to the rejected request field, such as `/routes/2/path`, when a single field caused the error.",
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
      description: "Maximum allowed request body size in bytes.",
    }),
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
        "Reason the service is unavailable, such as a system backup error or an update failure. When `service` is `node`, alloco is completing a restart or update and temporarily rejects mutations; retry after the `Retry-After` delay. When `service` is `disk`, the disk with alloco's data failed and retrying does not help; `detail` says what to do. When `service` is `engine`, the engine is back and alloco is recording its volumes again; retry in a moment. When `service` is `container`, alloco could not read one container's state.",
    }),
  },
) {}

const decodeMissing = Schema.decodeUnknownOption(Schema.Array(MissingRight));
const TRANSIENT_STATUSES: ReadonlySet<number> = new Set([502, 503, 504]);

const isTransientProblem = (error: unknown) =>
  Effect.map(
    Refusals.read(error),
    (refused) =>
      refused._tag === "unreachable" ||
      ((refused._tag === "status" || refused._tag === "problem") &&
        TRANSIENT_STATUSES.has(refused.status)),
  );

const problemBackoff = (interval: Duration.Input, patience: Duration.Input) =>
  Schedule.exponential(interval).pipe(
    Schedule.modifyDelay(({ duration }) =>
      Effect.succeed(Duration.min(duration, Duration.seconds(5))),
    ),
    Schedule.upTo({ duration: patience }),
  );

export const ClientProblems = {
  missingOf: (problem: Readonly<Record<string, unknown>>) =>
    Option.getOrElse(decodeMissing(problem["missing"]), (): ReadonlyArray<MissingRight> => []),
  absoluteLink: (link: string, origin: string | undefined) =>
    origin === undefined || origin === "" || !link.startsWith("/")
      ? link
      : new URL(link, origin).href,
  transient: isTransientProblem,
  backoff: problemBackoff,
  patiently: <A, E, R>(
    read: Effect.Effect<A, E, R>,
    interval: Duration.Input,
    patience: Duration.Input,
  ) =>
    Effect.retry(read, { while: isTransientProblem, schedule: problemBackoff(interval, patience) }),
};
