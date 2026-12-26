import { Access, Bytes, Console, Errors, MissingRights } from "@alloco/contract";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const CONFLICT: Readonly<Record<Errors.ConflictCode, string>> = {
  already_exists: "This resource already exists.",
  backup_destination_invalid: "The backup destination rejected this request.",
  backup_in_use: "This backup cannot be deleted yet.",
  backup_limit: "Manual backup limit reached. Delete a backup first.",
  backup_unavailable: "Backup archive unavailable. It is unfinished or missing.",
  bootstrap_completed: "This node is already set up.",
  budget_exceeded: "Exceeds the organisation's available resource budget.",
  build_busy: "Another build is running on this node. Try again once it finishes.",
  exec_limit: "Too many commands are running already. Try again once one finishes.",
  forward_limit: "Too many connections are forwarded already. Close some and try again.",
  builds_disabled: "Builds are disabled on this node.",
  built_in_role: "Built-in roles cannot be edited. Duplicate the role to customise it.",
  cap_below_usage: "The new disk limit is smaller than the volume's current usage.",
  console_not_attached: "The server is not running and cannot accept console commands.",
  console_command_too_long: Console.COMMAND_TOO_LONG,
  console_write_failed: "Failed to send the command to the server console.",
  disk_limit_exceeded: "A volume has exceeded its disk limit.",
  hostname_taken: "This hostname is already in use on this node.",
  integration_in_use: "This integration is still in use. Remove what uses it first.",
  invite_pending: "This invite is still pending. Revoke it before removing it.",
  key_patch_conflict: "This file's managed keys changed since you loaded it. Reload and try again.",
  last_node_admin:
    "At least one active person must keep every Node and Access permission on the node. Give someone else Node Admin first.",
  managed_file_conflict: "A managed file already exists at that path.",
  name_taken: "That name is already in use.",
  node_disk_full: "Not enough disk space on the node. Free up space and try again.",
  compression_stopped: "Stopped. Nothing was created.",
  compression_unconfirmed: "It is unclear whether the archive was created.",
  operation_not_stoppable: "This operation cannot be stopped now.",
  operation_not_recoverable: "This operation is not waiting for recovery.",
  organisation_not_empty:
    "Remove all projects, backup policies and integrations before deleting this organisation.",
  port_exists: "This server already has a mapping for that port.",
  port_live: "Stop the server before changing or unpublishing a live public port.",
  port_range_in_use: "This port range is still in use by one or more servers.",
  port_range_overlap: "This port range overlaps with another organisation's range.",
  port_unavailable: "That public port is unavailable.",
  project_not_empty: "Remove all servers, volumes and backups before deleting this project.",
  recipe_in_use: "This recipe is still used by one or more servers.",
  recipe_not_allowed:
    "This organisation does not run this recipe. Ask the node admin to allow it, or pick another recipe.",
  registry_taken: "That registry is already connected.",
  restore_refused: "This backup cannot be restored right now.",
  role_in_use: "This role is still assigned to members, tokens, or invites.",
  slug_taken: "That ID is already in use.",
  stale_revision: "This resource changed since you loaded it. Reload and try again.",
  start_safety_failed: "This server failed the pre-start safety check.",
  subnet_exhausted: "No available project subnets remain on this node.",
  unit_not_running: "This server is not running. Start it and try again.",
  unit_not_startable: "This server cannot start in its current state.",
  image_unresolved: "The image could not be read from its registry. Nothing was changed.",
  unit_not_waiting: "The server is not waiting on its dependencies.",
  update_in_progress:
    "An update or restart is already under way. Wait for it to finish or roll back.",
  update_unavailable: "There is no newer release to update to. Check for updates first.",
  update_unsupported: "This node cannot update or restart itself.",
  upload_in_progress:
    "An archive is already uploading into this volume. Wait for it, or cancel it.",
  upload_rejected: "The upload was rejected.",
  volume_has_backups:
    "Delete this volume’s backups before deleting the volume, or delete both together.",
  volume_incomplete: "A restore of a volume stopped halfway",
  volume_changed: "The volume changed while the archive uploaded. Import it again.",
  volume_in_use: "This volume is still mounted by a server.",
  volume_unavailable: "The disk of a volume is not mounted",
  volume_unmeasurable:
    "This volume's size could not be measured. Reduce its file count or folder depth, then try the backup again.",
};

const UNAVAILABLE: Readonly<Record<Errors.Unavailable["service"], string>> = {
  disk: "Alloco cannot read its data disk",
  gateway: "The gateway is unavailable.",
  backup_store: "The backup store is unavailable.",
  updater: "The update could not go ahead.",
  node: "Alloco is finishing a restart or update",
  container: "Alloco cannot read this server's state.",
  engine: "The engine is back, and Alloco is recording its volumes again.",
};

const VALIDATION: Readonly<Record<Errors.ValidationCode, string>> = {
  dependency_cycle: "This start order would create a circular dependency.",
  files_command_failed: "The file operation failed.",
  invalid_exec: "Invalid command.",
  invalid_expiry: "This expiry is in the past.",
  invalid_backup_policy: "Invalid backup policy.",
  invalid_build_args: "Invalid build arguments.",
  invalid_build_source: "Invalid build repository, ref, or path.",
  invalid_dependency: "One or more start-order dependencies are not valid.",
  invalid_domain: "This hostname cannot be used.",
  invalid_integration: "The integration could not be saved.",
  invalid_limits: "Resource limits are out of range.",
  invalid_node_settings: "These node settings cannot be saved.",
  invalid_recipe: "This recipe is not valid.",
  invalid_role: "An organisation's role cannot include a permission of the node.",
  invalid_share: "Invalid share target or receiving organisation.",
  invalid_token_grants: "This token follows your account and does not have grants to change.",
  invalid_unit: "Invalid server settings.",
  invalid_variable_edit: "One or more variable changes are invalid.",
  invalid_volume: "This volume cannot be used here.",
  key_patch_error: "Could not apply the managed key changes.",
  length_required: "The upload must state its size.",
  managed_file_too_large: "Managed files cannot exceed 4 MiB.",
  path_refused: "That path is outside the server's mounted volumes.",
  template_error: "Failed to render the template.",
  version_required: "Reload the file before saving.",
  wrong_master_key: "This key does not match.",
  wrong_password: "Wrong password.",
};

const RESOURCES: Readonly<Record<Errors.Capacity["resource"], string>> = {
  cpu: "CPU",
  memory: "Memory",
  disk: "Disk",
  inodes: "Entries",
};

const amountOf = ({ resource }: Errors.Capacity, value: number) => {
  switch (resource) {
    case "cpu":
      return `${(value / 1000).toFixed(2).replace(/\.?0+$/u, "")} CPU`;
    case "inodes":
      return `${value} ${value === 1 ? "entry" : "entries"}`;
    case "memory":
    case "disk":
      return Bytes.format(value);
  }
};

const shortfall = (capacity: Errors.Capacity) => {
  const [requested, available, limit] = [
    capacity.requested,
    capacity.available,
    capacity.limit,
  ].map((value) => amountOf(capacity, value));
  return capacity.volumeId === undefined
    ? `${RESOURCES[capacity.resource]}: requires ${requested}, with ${available} of ${limit} available.`
    : `A volume would use ${requested}, over its ${limit} limit.`;
};

const waitOf = (seconds: number) => {
  if (seconds < 60) return seconds === 1 ? "1 second" : `${seconds} seconds`;
  const minutes = Math.ceil(seconds / 60);
  return minutes === 1 ? "1 minute" : `${minutes} minutes`;
};

const REQUEST_PARTS = new Set(["payload", "path", "query", "headers"]);

const InvalidField = Schema.Struct({
  path: Schema.Array(Schema.Union([Schema.String, Schema.Finite])),
  message: Schema.String,
});

const invalidField = ({ path, message }: typeof InvalidField.Type) => {
  const [part, ...rest] = path;
  const field = (REQUEST_PARTS.has(`${part}`) ? rest : path).join(".");
  return field === "" ? message : `${field}: ${message}`;
};

const of = <const T extends string, const F extends Schema.Struct.Fields>(type: T, fields: F) =>
  Schema.Struct({ type: Schema.Literal(`https://alloco.dev/problems/${type}`), ...fields });

const decode = Schema.decodeUnknownOption(
  Schema.Union([
    of("validation", { code: Errors.ValidationCode }),
    of("conflict", {
      code: Errors.ConflictCode,
      capacity: Schema.optionalKey(Schema.Array(Errors.Capacity)),
    }),
    of("busy", {}),
    of("forbidden", {
      missing: Schema.Array(Access.MissingRight),
      detail: Schema.optionalKey(Schema.String),
    }),
    of("not-found", {}),
    of("unauthenticated", {}),
    of("unavailable", { service: Errors.Unavailable.fields.service }),
    of("engine-offline", {}),
    of("payload-too-large", {}),
    of("range-not-satisfiable", {}),
    of("too-many-requests", { retryAfterSeconds: Schema.Finite }),
    Schema.Struct({ type: Schema.Literal("about:blank"), errors: Schema.Array(InvalidField) }),
  ]),
);

const RETRY = "Try again in a moment.";
const REMEDIES = {
  disk: "Check the disk, then reboot the host.",
  node: `${RETRY} If it does not finish, open System in the settings.`,
};

interface Words {
  readonly title: string;
  /** Drops what the node said, where it names IDs or says less. */
  readonly detail?: null;
  readonly wholeNode?: true;
  readonly denied?: true;
  readonly points: ReadonlyArray<string>;
}

const words = (title: string, points: ReadonlyArray<string> = []): Words => ({ title, points });

const plainWords = (title: string, point: string): Words => ({
  ...words(title, [point]),
  detail: null,
});

/** What to do instead of what the node said. */
const PLAIN: Partial<Readonly<Record<Errors.ConflictCode, string>>> = {
  volume_incomplete: "Open Volumes to finish it first.",
  volume_unavailable: "Nothing was deleted. Node Health says what to do.",
};

/** Every screen fails for the same reason, which the panel says in full. */
const nodeWords = (title: string, point: string): Words => ({
  ...plainWords(title, point),
  wholeNode: true,
});

const denial = (point: string): Words => ({
  ...words("You may not do this", [point]),
  denied: true,
});

const describe = (problem: Option.Option.Value<ReturnType<typeof decode>>): Partial<Words> => {
  switch (problem.type) {
    case "https://alloco.dev/problems/validation":
      return words(VALIDATION[problem.code]);
    case "https://alloco.dev/problems/conflict": {
      const plain = PLAIN[problem.code];
      return plain === undefined
        ? words(CONFLICT[problem.code], (problem.capacity ?? []).map(shortfall))
        : plainWords(CONFLICT[problem.code], plain);
    }
    case "https://alloco.dev/problems/busy":
      return words("Another operation is in progress. Try again once it finishes.");
    case "https://alloco.dev/problems/forbidden":
      return problem.missing.length === 0
        ? denial(problem.detail ?? "Ask an admin for access.")
        : denial(MissingRights.request(problem.missing));
    case "https://alloco.dev/problems/not-found":
      return words("This resource was not found, or you don't have access to it.");
    case "https://alloco.dev/problems/unauthenticated":
      return words("Your session has expired. Please sign in again.");
    case "https://alloco.dev/problems/unavailable":
      return problem.service === "disk" || problem.service === "node"
        ? nodeWords(UNAVAILABLE[problem.service], REMEDIES[problem.service])
        : words(UNAVAILABLE[problem.service], [RETRY]);
    case "https://alloco.dev/problems/engine-offline":
      return nodeWords("The container engine is offline", "Alloco will reconnect automatically.");
    case "https://alloco.dev/problems/payload-too-large":
      return words("The file is too large.");
    case "https://alloco.dev/problems/range-not-satisfiable":
      return words("The file changed while it was played.", [
        "Reopen it to play it from the start.",
      ]);
    case "https://alloco.dev/problems/too-many-requests":
      return words("Too many failed sign-in attempts.", [
        `Wait ${waitOf(problem.retryAfterSeconds)} before trying again.`,
      ]);
    case "about:blank":
      return { points: problem.errors.map(invalidField) };
  }
};

/** The panel's own words for a problem the node declares, and nothing for any other. */
export const wordsOf = (error: unknown): Partial<Words> =>
  Option.match(decode(error), { onNone: () => ({}), onSome: describe });
