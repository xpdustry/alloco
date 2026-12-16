import { Bytes } from "@alloco/contract/pure";

import type { components, operations } from "./schema.d.ts";
import { isObject, typeOf } from "./wire.ts";

type Schemas = components["schemas"];

type ResponsesOf<O> = O extends { readonly responses: infer R } ? R[keyof R] : never;

type ProblemBodyOf<R> = R extends {
  readonly content: { readonly "application/problem+json": infer B };
}
  ? B
  : never;

export type WireProblem = ProblemBodyOf<ResponsesOf<operations[keyof operations]>>;

interface BoundaryProblem {
  readonly type: "boundary";
  readonly uri: string;
  readonly title: string;
  readonly detail?: string;
}

type MissingRight = Schemas["MissingRight"];
type Capacity = Schemas["Capacity"];

const textOf = (value: unknown): string | undefined =>
  typeof value === "string" && value !== "" ? value : undefined;

const UNREACHABLE = new Set([502, 503, 504]);

const fallbackTitle = (status: number) => {
  if (status === 0) return "Unable to reach the node.";
  if (UNREACHABLE.has(status)) return "The node is temporarily unreachable. Try again in a moment.";
  return `Request failed (${status}).`;
};

const field = (body: unknown, key: string) => textOf(isObject(body) ? body[key] : undefined);

const isMarkup = (text: string) => /^\s*<[a-z!/]/iu.test(text) && text.includes(">");

const plainTextOf = (body: unknown) => {
  const text = textOf(body);
  return text === undefined || isMarkup(text) ? undefined : text;
};

const detailOf = (body: unknown) => field(body, "detail") ?? plainTextOf(body);

const boundaryOf = (body: unknown, status: number): BoundaryProblem => {
  const detail = detailOf(body);
  const base = {
    type: "boundary" as const,
    uri: field(body, "type") ?? "about:blank",
    title: field(body, "title") ?? fallbackTitle(status),
  };
  return detail === undefined ? base : { ...base, detail };
};

type AnyProblem = WireProblem | BoundaryProblem;

const codeOf = (problem: AnyProblem) => ("code" in problem ? problem.code : null);
const missingOf = (problem: AnyProblem) => ("missing" in problem ? problem.missing : []);
const capacityOf = (problem: AnyProblem) => ("capacity" in problem ? (problem.capacity ?? []) : []);

export class ProblemError extends Error {
  readonly problem: AnyProblem;
  readonly status: number;
  readonly type: string;
  readonly title: string;
  readonly detail: string | null;
  readonly code: string | null;
  readonly missing: ReadonlyArray<MissingRight>;
  readonly capacity: ReadonlyArray<Capacity>;
  readonly reference: string | null;

  constructor(body: unknown, status: number, reference: string | null = null) {
    const problem = isProblem(body) ? body : boundaryOf(body, status);
    const summary = describeProblem(problem);
    super(summary.title);
    this.name = "ProblemError";
    this.problem = problem;
    this.status = status;
    this.type = problem.type === "boundary" ? problem.uri : problem.type;
    this.title = summary.title;
    this.detail = summary.detail;
    this.code = codeOf(problem);
    this.missing = missingOf(problem);
    this.capacity = capacityOf(problem);
    this.reference = reference;
  }
}

const CATEGORY: Readonly<Record<Schemas["Category"], string>> = {
  console: "Console",
  power: "Power",
  data: "Data",
  config: "Configuration",
  network: "Network",
  access: "Access",
  node: "Node",
};

const PLACES = new Map([
  ["org", "the organisation"],
  ["project", "the project"],
  ["unit", "the server"],
]);

const placeOf = (scope: string): string =>
  scope === "node" ? "the node" : (PLACES.get(scope.slice(0, scope.indexOf(":"))) ?? scope);

type RightOf = { readonly [R in MissingRight as R["kind"]]: R };

const MISSING: { readonly [K in keyof RightOf]: (right: RightOf[K]) => string } = {
  level: (right) =>
    `Requires ${CATEGORY[right.category]} ${right.level} permission on ${placeOf(right.scope)}.`,
  membership: (right) => `Requires membership in ${placeOf(right.scope)}.`,
  person: () => "Only user accounts can do this, not agent tokens.",
};

const missingText = <K extends keyof RightOf>(kind: K, right: RightOf[K]) => MISSING[kind](right);

export const describeMissing = (right: MissingRight): string => missingText(right.kind, right);

const amountOf = (capacity: Capacity, value: number) =>
  capacity.resource === "cpu"
    ? `${(value / 1000).toFixed(2).replace(/\.?0+$/u, "")} CPU`
    : capacity.resource === "inodes"
      ? `${value} ${value === 1 ? "entry" : "entries"}`
      : Bytes.format(value);

const RESOURCES: Readonly<Record<Capacity["resource"], string>> = {
  cpu: "CPU",
  memory: "Memory",
  disk: "Disk",
  inodes: "Entries",
};

const describeCapacity = (capacity: Capacity): string =>
  capacity.volumeId === undefined
    ? `${RESOURCES[capacity.resource]}: requires ${amountOf(capacity, capacity.requested)}, with ${amountOf(capacity, capacity.available)} of ${amountOf(capacity, capacity.limit)} available.`
    : `Volume ${capacity.volumeId} would use ${amountOf(capacity, capacity.requested)}, exceeding its ${amountOf(capacity, capacity.limit)} limit.`;

const CONFLICT: Readonly<Record<Schemas["ConflictCode"], string>> = {
  already_exists: "This resource already exists.",
  backup_destination_invalid: "The backup destination rejected this request.",
  backup_in_use: "A restore or another operation is using this backup.",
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
  console_write_failed: "Failed to send the command to the server console.",
  disk_limit_exceeded: "A volume has exceeded its disk limit.",
  hostname_taken: "This hostname is already in use on this node.",
  integration_in_use: "This integration is still in use. Remove what uses it first.",
  key_patch_conflict: "This file's managed keys changed since you loaded it. Reload and try again.",
  last_node_admin:
    "At least one active person must keep full Node and Access permission on the node. Grant it to someone else first.",
  managed_file_conflict: "A managed file already exists at that path.",
  name_taken: "That name is already in use.",
  node_disk_full: "Not enough disk space on the node. Free up space and try again.",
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
  slug_taken: "That slug is already in use.",
  stale_revision: "This resource changed since you loaded it. Reload and try again.",
  start_safety_failed: "This server failed the pre-start safety check.",
  subnet_exhausted: "No available project subnets remain on this node.",
  unit_not_running: "This server is not running. Start it and try again.",
  unit_not_startable: "This server cannot start in its current state.",
  image_unresolved: "The image could not be read from its registry. Nothing was changed.",
  unit_not_waiting: "The server is not waiting on its dependencies.",
  update_in_progress: "An update is already under way. Wait for it to finish or roll back.",
  update_unavailable: "There is no newer release to update to. Check for updates first.",
  update_unsupported: "This node cannot update itself.",
  upload_in_progress:
    "An archive is already uploading into this volume. Wait for it, or cancel it.",
  upload_rejected: "The upload was rejected.",
  volume_has_backups:
    "Delete this volume’s backups before deleting the volume, or delete both together.",
  volume_changed: "The volume changed while the archive uploaded. Import it again.",
  volume_in_use: "This volume is still mounted by a server.",
  volume_unmeasurable:
    "This volume's size could not be measured. Reduce its file count or folder depth, then try the backup again.",
};

type Unavailable = Extract<
  WireProblem,
  { readonly type: "https://alloco.dev/problems/unavailable" }
>;

const UNAVAILABLE: Readonly<Record<Unavailable["service"], string>> = {
  gateway: "The gateway is unavailable.",
  backup_store: "The backup store is unavailable.",
  updater: "The update could not go ahead.",
};

const VALIDATION: Readonly<Record<Schemas["ValidationCode"], string>> = {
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
  invalid_recipe: "This recipe is not valid.",
  invalid_share: "Invalid share target or receiving organisation.",
  invalid_unit: "Invalid server settings.",
  invalid_variable_edit: "One or more variable changes are invalid.",
  invalid_volume: "This volume cannot be used here.",
  key_patch_error: "Could not apply the managed key changes.",
  length_required: "The upload must state its size.",
  managed_file_too_large: "Managed files cannot exceed 4 MiB.",
  path_refused: "That path is outside the server's mounted volumes.",
  template_error: "Failed to render the template.",
  version_required: "Reload the file before saving.",
};

export interface ProblemSummary {
  readonly title: string;
  readonly detail: string | null;
  readonly points: ReadonlyArray<string>;
}

const waitOf = (seconds: number) => {
  if (seconds < 60) return seconds === 1 ? "1 second" : `${seconds} seconds`;
  const minutes = Math.ceil(seconds / 60);
  return minutes === 1 ? "1 minute" : `${minutes} minutes`;
};

type ProblemOf = { readonly [P in WireProblem as P["type"]]: P };

type Said = Omit<ProblemSummary, "detail">;

const plain = (title: string, points: ReadonlyArray<string> = []): Said => ({ title, points });

const REQUEST_PARTS = new Set(["payload", "path", "query", "headers"]);

const describeValidationError = (error: {
  readonly path: ReadonlyArray<string | number>;
  readonly message: string;
}): string => {
  const segments =
    typeof error.path[0] === "string" && REQUEST_PARTS.has(error.path[0])
      ? error.path.slice(1)
      : error.path;
  const field = segments.map(String).join(".");
  return field === "" ? error.message : `${field}: ${error.message}`;
};

const badRequestPoints = (problem: ProblemOf["about:blank"]): ReadonlyArray<string> =>
  "errors" in problem && Array.isArray(problem.errors)
    ? problem.errors.map(describeValidationError)
    : [];

/** Exhaustive map of typed wire problem describers; adding a contract problem fails typecheck until handled here. */
const DESCRIBERS: { readonly [K in keyof ProblemOf]: (problem: ProblemOf[K]) => Said } = {
  "https://alloco.dev/problems/validation": (problem) => plain(VALIDATION[problem.code]),
  "https://alloco.dev/problems/conflict": (problem) =>
    plain(CONFLICT[problem.code], (problem.capacity ?? []).map(describeCapacity)),
  "https://alloco.dev/problems/busy": () =>
    plain("Another operation is in progress. Try again once it finishes."),
  // A refusal no right would lift (an organisation that only runs recipes) says why in `detail`.
  "https://alloco.dev/problems/forbidden": (problem) =>
    problem.missing.length === 0 && problem.detail !== undefined
      ? plain(problem.detail)
      : plain(
          "You don't have permission to perform this action.",
          problem.missing.map(describeMissing),
        ),
  "https://alloco.dev/problems/not-found": () =>
    plain("This resource was not found, or you don't have access to it."),
  "https://alloco.dev/problems/unauthenticated": () =>
    plain("Your session has expired. Please sign in again."),
  "https://alloco.dev/problems/unavailable": (problem) =>
    plain(UNAVAILABLE[problem.service], ["Try again in a moment."]),
  "https://alloco.dev/problems/engine-offline": () =>
    plain("The container engine is offline.", ["alloco will reconnect automatically."]),
  "https://alloco.dev/problems/payload-too-large": () => plain("The file is too large."),
  "https://alloco.dev/problems/not-ready": () =>
    plain("alloco is not ready yet.", ["Check Node Health for details."]),
  "https://alloco.dev/problems/too-many-requests": (problem) =>
    plain("Too many failed sign-in attempts.", [
      `Wait ${waitOf(problem.retryAfterSeconds)} before trying again.`,
    ]),
  "about:blank": (problem) =>
    plain(problem.title ?? "The request was rejected.", badRequestPoints(problem)),
};

const isProblem = (value: unknown): value is WireProblem => {
  const type = typeOf(value);
  return type !== undefined && Object.hasOwn(DESCRIBERS, type);
};

const describeAs = <K extends keyof ProblemOf>(type: K, problem: ProblemOf[K]) =>
  DESCRIBERS[type](problem);

export const describeProblem = (problem: AnyProblem): ProblemSummary => ({
  ...(problem.type === "boundary" ? plain(problem.title) : describeAs(problem.type, problem)),
  detail: problem.detail ?? null,
});

export const refused = (error: unknown) =>
  error instanceof ProblemError && error.status >= 400 && error.status < 500;

/**
 * The node says this is not to be had: it is gone, or not the caller's. Unlike `refused`, not for
 * an ended session (401) or asking too often (429), which say nothing of what was asked for.
 */
export const withheld = (error: unknown) =>
  error instanceof ProblemError && (error.status === 403 || error.status === 404);

export const isNotFound = (error: unknown) => error instanceof ProblemError && error.status === 404;

export const isStale = (error: unknown) =>
  error instanceof ProblemError && error.code === "stale_revision";

export const problemText = (error: unknown): string => {
  if (error instanceof ProblemError) return error.title;
  if (error instanceof Error) return error.message;
  if (typeof error === "string" && error !== "") return error;
  return "Something went wrong.";
};

export const referenceOf = (error: unknown): string | null =>
  error instanceof ProblemError ? error.reference : null;
