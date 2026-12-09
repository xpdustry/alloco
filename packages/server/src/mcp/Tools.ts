import {
  Access,
  Backups,
  Builds,
  Catalog,
  Console,
  Events,
  Files,
  Gateway,
  History,
  Ids,
  NodeStatusSnapshot,
  Runtime,
} from "@alloco/contract";
import { TokenExtension } from "@alloco/contract/pure";
import { Tool, Toolkit } from "effect/ai";
import * as Context from "effect/Context";
import * as Schema from "effect/Schema";

/** Most characters of text (logs, file contents, recipe YAML) one tool result carries. */
export const MAX_TEXT_CHARS = 131_072;
/** Most console lines one read returns. */
export const MAX_LOG_LINES = 500;
/** Points per metric series returned by default, and at most. */
export const METRIC_POINTS = { default: 60, max: 360 } as const;
/** Builds returned by default. */
export const BUILD_PAGE = 20;

const changed = <S extends Schema.Top>(result: S) =>
  Schema.Struct({ result, next: Schema.optionalKey(Schema.String) });

const Refused = Schema.Struct({
  status: Schema.Int,
  title: Schema.String,
  hint: Schema.String,
  missing: Schema.optionalKey(Schema.Array(Access.MissingRight)),
  extendUrl: Schema.optionalKey(Schema.String),
  problem: Schema.Record(Schema.String, Schema.Unknown),
});
export type Refused = typeof Refused.Type;

const READS = Context.make(Tool.Readonly, true).pipe(
  Context.add(Tool.Destructive, false),
  Context.add(Tool.Idempotent, true),
  Context.add(Tool.OpenWorld, false),
);

const writes = (options: { readonly destructive: boolean; readonly idempotent: boolean }) =>
  Context.make(Tool.Destructive, options.destructive).pipe(
    Context.add(Tool.Idempotent, options.idempotent),
    Context.add(Tool.OpenWorld, false),
  );

const CREATES = writes({ destructive: false, idempotent: false });
const CHANGES = writes({ destructive: true, idempotent: false });
const REMOVES = writes({ destructive: true, idempotent: true });

const limitUpTo = (maximum: number, what: string) =>
  Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum })).annotate({
      description: `Max ${what} to return (1-${maximum}).`,
    }),
  );

const OrgId = Ids.OrgId.annotate({ description: "Organisation ID (org_...)." });
const UnitId = Ids.UnitId.annotate({ description: "Unit ID (unt_...)." });
const ProjectId = Ids.ProjectId.annotate({ description: "Project ID (prj_...)." });
const OperationId = Ids.OperationId.annotate({ description: "Operation ID (op_...)." });
const VolumeId = Ids.VolumeId.annotate({ description: "Volume ID (vol_...)." });
const BuildId = Ids.BuildId.annotate({ description: "Build ID (bld_...)." });
const BackupId = Ids.BackupId.annotate({ description: "Backup ID (bak_...)." });
const RecipeId = Ids.RecipeId.annotate({ description: "Recipe ID (rcp_...)." });
const RunId = Ids.RunId.annotate({ description: "Run ID (run_...) from alloco_unit_runs." });
const PortId = Ids.PortId.annotate({ description: "Port ID (prt_...) from alloco_unit_get." });
const DomainId = Ids.DomainClaimId.annotate({
  description: "Domain ID (dom_...) from alloco_unit_get.",
});

const UnitParams = { unitId: UnitId };

const OverviewUnit = Schema.Struct({
  id: Ids.UnitId,
  name: Schema.String,
  kind: Catalog.UnitKind,
  wantedState: Catalog.WantedState,
  observedState: Schema.NullOr(Events.UnitState),
  cause: Schema.NullOr(Schema.String),
});

const Overview = Schema.Struct({
  organisations: Schema.Array(
    Schema.Struct({
      id: Ids.OrgId,
      name: Schema.String,
      budget: Access.Budget,
      recipePolicy: Access.RecipePolicy,
      dnsIntegrations: Schema.Struct({
        id: Ids.IntegrationId,
        name: Schema.String,
        zone: Schema.String,
      }).pipe(Schema.Array, Schema.NullOr),
      projects: Schema.Array(
        Schema.Struct({
          id: Ids.ProjectId,
          name: Schema.String,
          units: Schema.Array(OverviewUnit),
        }),
      ),
    }),
  ),
  needsAttention: Schema.Array(Runtime.Operation),
  running: Schema.Array(Runtime.Operation),
});

const overview = Tool.make("alloco_overview", {
  description:
    "List all visible organisations, projects, and units with wanted/observed states, plus running or needs_attention operations. Call this first to discover IDs. Each organisation's `recipePolicy` says what its servers may run: with `recipesOnly`, only recipe servers (no image, process or build); `allowedRecipeIds` null means every recipe (alloco_recipes_list with its `organisationId` lists them). `dnsIntegrations` are its Cloudflare integrations (null if unreadable), whose `id` domains take as `dnsIntegrationId`.",
  success: Overview,
  failure: Refused,
}).annotateMerge(READS);

const RecipeSummary = Schema.Struct({
  ...Catalog.Recipe.fields,
  latestRevision: Catalog.RecipeRevisionSummary,
});

const recipesList = Tool.make("alloco_recipes_list", {
  description:
    "List the recipes games can be created from, without their YAML; with `organisationId`, only those that organisation may run. Pass a recipe's `latestRevision.id` as `recipeRevisionId` to alloco_unit_create; read its YAML (variables, ports, volumes it expects) with alloco_recipe_get.",
  parameters: Schema.Struct({ organisationId: Schema.optionalKey(OrgId) }),
  success: Schema.Struct({ recipes: Schema.Array(RecipeSummary) }),
  failure: Refused,
}).annotateMerge(READS);

const recipeGet = Tool.make("alloco_recipe_get", {
  description: `Get a recipe and the YAML of its latest revision, or of \`revisionId\`. YAML longer than ${MAX_TEXT_CHARS} characters is cut (\`truncated\`).`,
  parameters: Schema.Struct({
    recipeId: RecipeId,
    revisionId: Schema.optionalKey(
      Ids.RecipeRevisionId.annotate({ description: "Revision ID (rcv_...); latest if omitted." }),
    ),
  }),
  success: Schema.Struct({
    recipe: RecipeSummary,
    revision: Catalog.RecipeRevision,
    truncated: Schema.Boolean,
  }),
  failure: Refused,
}).annotateMerge(READS);

const projectCreate = Tool.make("alloco_project_create", {
  description: `Create an empty project in an organisation; add volumes with alloco_volume_edit and units with alloco_unit_create. Returns the project.`,
  parameters: Schema.Struct({ orgId: OrgId, ...Catalog.ProjectCreate.fields }),
  success: changed(Catalog.Project),
  failure: Refused,
}).annotateMerge(CREATES);

const UnitDetail = Schema.Struct({
  unit: Catalog.Unit,
  ports: Catalog.UnitPort.pipe(Schema.Array, Schema.NullOr),
  domains: Gateway.Domain.pipe(Schema.Array, Schema.NullOr),
});

const unitGet = Tool.make("alloco_unit_get", {
  description:
    "Get a unit's state, runtime cause, limits, process, mounts, ports, and domains (each null if unreadable). Returns 404 if missing or hidden.",
  parameters: Schema.Struct(UnitParams),
  success: UnitDetail,
  failure: Refused,
}).annotateMerge(READS);

const unitPower = Tool.make("alloco_unit_power", {
  description: `Start, stop, or restart a unit, or cancel its dependency wait. Starts run asynchronously; check status with alloco_unit_get.`,
  parameters: Schema.Struct({ ...UnitParams, action: Runtime.PowerAction }),
  success: changed(Runtime.PowerActionResult),
  failure: Refused,
}).annotateMerge(CHANGES);

const consoleSend = Tool.make("alloco_console_send", {
  description: `Send a command line to a running unit's console. Returns the command echo's \`seq\`; pass it as \`after\` to alloco_console_output to read replies.`,
  parameters: Schema.Struct({
    ...UnitParams,
    command: Console.ConsoleCommand.fields.command.annotate({
      description: "Command line to write to stdin.",
    }),
  }),
  success: changed(Console.ConsoleCommandSent),
  failure: Refused,
}).annotateMerge(CHANGES);

const consoleOutput = Tool.make("alloco_console_output", {
  description: `Read a unit's console lines after \`after\` (oldest first). Read on with \`after\` set to the last line's \`seq\`; \`latestSeq\` is the newest line held, \`truncated\` that lines after the cursor were pruned. At most ${MAX_TEXT_CHARS} characters per call.`,
  parameters: Schema.Struct({
    ...UnitParams,
    after: Schema.optionalKey(
      Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).annotate({
        description: "Return lines after this seq.",
      }),
    ),
    limit: limitUpTo(MAX_LOG_LINES, "lines"),
  }),
  success: Console.ConsoleOutput,
  failure: Refused,
}).annotateMerge(READS);

const unitRuns = Tool.make("alloco_unit_runs", {
  description:
    "List a unit's container runs, newest first, with exit code and `cause` (crash, oom, planned_stop...). A crash followed by a newer run is a restart alloco made. Read a run's output with alloco_run_logs; pass `nextBefore` as `before` to paginate.",
  parameters: Schema.Struct({
    ...UnitParams,
    before: Schema.optionalKey(
      Ids.RunId.annotate({ description: "Pagination cursor from nextBefore (run_...)." }),
    ),
    limit: limitUpTo(Runtime.MAX_PAGE_LIMIT, "runs"),
  }),
  success: Runtime.UnitRunList,
  failure: Refused,
}).annotateMerge(READS);

const runLogs = Tool.make("alloco_run_logs", {
  description: `Read the newest console lines of one run (oldest first), e.g. why a crashed run exited. \`truncated\`: earlier lines were cut; \`available\` false: the console no longer keeps them. At most ${MAX_TEXT_CHARS} characters per call.`,
  parameters: Schema.Struct({
    ...UnitParams,
    runId: RunId,
    limit: limitUpTo(MAX_LOG_LINES, "lines"),
  }),
  success: Runtime.RunLogs,
  failure: Refused,
}).annotateMerge(READS);

const unitMetrics = Tool.make("alloco_unit_metrics", {
  description: `Read a unit's resource use since \`since\` (default: one hour ago): \`samples\` of the live hour (CPU cores, memory bytes, cumulative network and disk bytes) and per-minute \`rollups\` kept 7 days, oldest first. Only the newest \`points\` of each series are returned (default ${METRIC_POINTS.default}); \`omitted\` counts the older ones left out.`,
  parameters: Schema.Struct({
    ...UnitParams,
    since: Schema.optionalKey(
      Schema.DateTimeUtcFromString.annotate({ description: "ISO-8601 UTC start of the window." }),
    ),
    points: limitUpTo(METRIC_POINTS.max, "points per series"),
  }),
  success: Schema.Struct({
    ...Runtime.UnitMetrics.fields,
    omitted: Schema.Struct({ samples: Schema.Int, rollups: Schema.Int }),
  }),
  failure: Refused,
}).annotateMerge(READS);

const PathParams = { ...UnitParams, path: Files.FilePath };

const filesList = Tool.make("alloco_files_list", {
  description:
    "List entries in a directory inside a unit's volumes. `path` must be absolute inside the container.",
  parameters: Schema.Struct(PathParams),
  success: Files.FileListing,
  failure: Refused,
}).annotateMerge(READS);

const Encoding = Schema.Literals(["utf8", "base64"]);

const FileText = Schema.Struct({
  path: Schema.String,
  mode: Schema.String,
  version: Schema.String.annotate({
    description: "What a write based on this read passes as `version`.",
  }),
  encoding: Encoding,
  content: Schema.String,
});

const filesRead = Tool.make("alloco_files_read", {
  description: `Read a file of up to ${MAX_TEXT_CHARS} bytes from a server's volumes, including its octal mode. Returns UTF-8 text or base64 for binary files; see \`encoding\`. Files marked \`managed\` are written from the server's settings. Templates may contain secrets and cannot be read with a token.`,
  parameters: Schema.Struct(PathParams),
  success: FileText,
  failure: Refused,
}).annotateMerge(READS);

const filesWrite = Tool.make("alloco_files_write", {
  description: `Write or overwrite a file in a unit's volumes. \`encoding\` defaults to \`utf8\` (use \`base64\` for binary). Refused (\`stale_revision\`) when the file changed since the read whose \`version\` it passes: read it again and redo the change. Returns the new \`version\`.`,
  parameters: Schema.Struct({
    ...PathParams,
    version: Files.FileVersion.annotate({
      description:
        "The `version` alloco_files_read returned for the file this write replaces; `*` replaces whatever is there, `new` only creates a file that does not exist yet.",
    }),
    content: Schema.String.annotate({
      description: "File contents (UTF-8 string or base64 per encoding).",
    }),
    encoding: Schema.optionalKey(
      Encoding.annotate({ description: "Input encoding: utf8 (default) or base64." }),
    ),
  }),
  success: changed(
    Schema.Struct({ path: Schema.String, bytes: Schema.Int, version: Files.FileVersion }),
  ),
  failure: Refused,
}).annotateMerge(CHANGES);

const op = <const O extends string, F extends Schema.Struct.Fields>(name: O, fields: F) =>
  Schema.Struct({ op: Schema.Literal(name), ...fields });

const FilesEdit = Schema.Union([
  op("mkdir", Files.FileTarget.fields),
  op("rename", Files.FileRename.fields),
  op("delete", Files.FileTarget.fields),
  op("extract", Files.ArchiveExtract.fields),
  op("compress", Files.ArchiveCompress.fields),
]).annotate({
  description:
    "`mkdir` a directory (parents too); `rename` (never replaces `to`); `delete` a file or directory with its contents; `extract` a tar/zip `archive` into a folder; `compress` a file or folder into `archive`, the extension (.tar.gz, .tar.xz, .tar.zst, .zip, .tar) picking the format. `replace` lets extract/compress overwrite.",
});

const filesEdit = Tool.make("alloco_files_edit", {
  description: `Manage files in a unit's volumes, one \`edit\` per call: mkdir, rename, delete, extract or compress (paths absolute inside the container). mkdir answers \`null\` once done; the others run as an operation and return its \`operationId\`: follow it with alloco_operation_get, whose \`problem\` says why a refused one failed (\`already_exists\` with \`entries\`: retry with \`replace\`). Write contents with alloco_files_write.`,
  parameters: Schema.Struct({ ...UnitParams, edit: FilesEdit }),
  success: changed(Schema.NullOr(Backups.OperationAccepted)),
  failure: Refused,
}).annotateMerge(CHANGES);

const unitCreate = Tool.make("alloco_unit_create", {
  description: `Create a unit in a project with its process or recipe revision, limits, mounts (new volumes too), ports, variables and start order, all or nothing; \`start\` starts it once ready. Apps run either a registry \`image\` or a succeeded \`buildId\`, never both; games take a \`recipeRevisionId\` from alloco_recipes_list (pass the organisation's \`organisationId\`: an organisation whose \`recipePolicy\` in alloco_overview is \`recipesOnly\` runs nothing else). Returns the unit and the \`operationId\` preparing it (null when nothing runs); track it via alloco_operation_get.`,
  parameters: Schema.Struct({ projectId: ProjectId, ...Catalog.UnitCreate.fields }),
  success: changed(Catalog.UnitChange),
  failure: Refused,
}).annotateMerge(CREATES);

const unitEdit = Tool.make("alloco_unit_edit", {
  description: `Edit a server's name, limits, process, recipe revision, start order or full mount list. Send the \`revision\` from alloco_unit_get. If the server changed, returns \`stale_revision\` without changes. Limits apply immediately. Process, recipe and mount changes apply on the next restart (\`config.pendingRestart\`).`,
  parameters: Schema.Struct({ ...UnitParams, ...Catalog.UnitUpdate.fields }),
  success: changed(Catalog.UnitChange),
  failure: Refused,
}).annotateMerge(CHANGES);

const unitDelete = Tool.make("alloco_unit_delete", {
  description: `Stop and delete a unit as an operation; its volumes stay. Refused while other units start after it. Returns \`operationId\`.`,
  parameters: Schema.Struct(UnitParams),
  success: changed(Backups.OperationAccepted),
  failure: Refused,
}).annotateMerge(REMOVES);

const unitRecipe = Tool.make("alloco_unit_recipe", {
  description: `Run a game unit's recipe: \`install\`, \`update\` (a safety backup of each writable volume first), or \`reinstall\` (safety backups, then the recipe's wipe set is deleted). Other units writing to its volumes are stopped and started again. Returns \`operationId\`; repeating it while it runs returns the same one.`,
  parameters: Schema.Struct({
    ...UnitParams,
    phase: Schema.Literals(["install", "update", "reinstall"]),
  }),
  success: changed(Backups.OperationAccepted),
  failure: Refused,
}).annotateMerge(CHANGES);

const VariableScope = {
  projectId: Schema.optionalKey(
    ProjectId.annotate({ description: "Project ID (prj_...): its shared variables." }),
  ),
  unitId: Schema.optionalKey(UnitId.annotate({ description: "Unit ID (unt_...): its own." })),
};

const SCOPE = "Pass exactly one of `projectId` (variables every unit in it sees) or `unitId`.";

const SafeVariables = Schema.Array(Catalog.Variable);

const variablesList = Tool.make("alloco_variables_list", {
  description: `List environment variables with their \`revision\`. ${SCOPE} Secret values are always null.`,
  parameters: Schema.Struct(VariableScope),
  success: Schema.Struct({ variables: SafeVariables }),
  failure: Refused,
}).annotateMerge(READS);

const variablesEdit = Tool.make("alloco_variables_edit", {
  description: `Set or remove environment variables, all or nothing. ${SCOPE} Each edit names the \`revision\` it read (null to create); if any changed since, returns \`stale_revision\` without changes. Units see changes on their next start. Returns the variables, secret values null.`,
  parameters: Schema.Struct({ ...VariableScope, ...Catalog.VariableEdits.fields }),
  success: changed(SafeVariables),
  failure: Refused,
}).annotateMerge(CHANGES);

const PortsEdit = Schema.Union([
  op("add", Catalog.PortCreate.fields),
  op("update", { portId: PortId, ...Catalog.PortUpdate.fields }),
  op("remove", { portId: PortId }),
]).annotate({
  description:
    "`add` a container port (`http` ports carry `http` domains, published TCP or UDP ports `direct` ones; `hostPort` publishes it on the node from the organisation's ranges); `update` publishes, moves or (null) unpublishes it (unpublishing releases its `direct` domains); `remove` deletes it and its domains.",
});

const portsEdit = Tool.make("alloco_ports_edit", {
  description: `Add, publish or remove one of a unit's ports per call. A running unit publishes a new port on its next start; moving a published one is refused (\`port_live\`) until it stops. Returns the port (null on remove).`,
  parameters: Schema.Struct({ ...UnitParams, edit: PortsEdit }),
  success: changed(Schema.NullOr(Catalog.UnitPort)),
  failure: Refused,
}).annotateMerge(CHANGES);

const DomainsEdit = Schema.Union([
  op("claim", Gateway.DomainClaim.fields),
  op("update", { domainId: DomainId, ...Gateway.DomainUpdate.fields }),
  op("retry", { domainId: DomainId }),
  op("release", { domainId: DomainId }),
]).annotate({
  description:
    "`claim` attaches a hostname to a unit port; `update` changes its DNS integration, origin lock, or managed DNS settings; `retry` re-checks verification, certificates, and Cloudflare DNS records; `release` removes it. HTTP ports create `http` domains routed over HTTPS (with optional Cloudflare `provisionDns` and `proxied`); published TCP/UDP ports create `direct` domains (`hostname:hostPort`) with DNS-only A/AAAA records managed through a required Cloudflare `dnsIntegrationId` (`originLock`, `proxied`, and `provisionDns: false` are rejected, and `update` only switches integrations).",
});

const domainsEdit = Tool.make("alloco_domains_edit", {
  description: `Claim, update, retry, or release one unit domain per call (\`http\` for HTTP ports, \`direct\` for published TCP/UDP ports). Inspect domains, certificates, and \`dns\` sync status via alloco_unit_get; find Cloudflare integration IDs via alloco_overview. Returns the domain (null on release).`,
  parameters: Schema.Struct({ ...UnitParams, edit: DomainsEdit }),
  success: changed(Schema.NullOr(Gateway.Domain)),
  failure: Refused,
}).annotateMerge(CHANGES);

const volumesList = Tool.make("alloco_volumes_list", {
  description:
    "List a project's volumes with their cap, owner, backup policy, the units mounting them, and `revision`.",
  parameters: Schema.Struct({ projectId: ProjectId }),
  success: Schema.Struct({ volumes: Runtime.VolumeList.fields.volumes }),
  failure: Refused,
}).annotateMerge(READS);

const VolumeEdit = Schema.Union([
  op("create", { projectId: ProjectId, ...Runtime.VolumeCreate.fields }),
  op("cap", { volumeId: VolumeId, ...Runtime.VolumeCapUpdate.fields }),
  op("delete", {
    volumeId: VolumeId,
    deleteBackups: Schema.optionalKey(
      Schema.Boolean.annotate({
        description:
          "Delete every backup of the volume with it. Without it, a volume with backups is refused (`volume_has_backups`).",
      }),
    ),
  }),
]).annotate({
  description:
    "`create` a volume in a project, capped in bytes against its disk budget; `cap` changes the cap (send the volume's `revision`; refused below what it holds); `delete` an unmounted volume and its data.",
});

const volumeEdit = Tool.make("alloco_volume_edit", {
  description: `Create, re-cap or delete one volume per call. Mount a new volume with alloco_unit_create or alloco_unit_edit. Returns the volume (null on delete).`,
  parameters: Schema.Struct({ edit: VolumeEdit }),
  success: changed(Schema.NullOr(Runtime.Volume)),
  failure: Refused,
}).annotateMerge(CHANGES);

const operationsList = Tool.make("alloco_operations_list", {
  description:
    "List visible operations, newest first, optionally filtered by scope and state. Pass `nextBefore` as `before` to paginate.",
  parameters: Schema.Struct({
    scope: Schema.optionalKey(
      Runtime.Place.annotate({
        description: "Scope filter: org:<id>, project:<id>, unit:<id>, or node.",
      }),
    ),
    state: Schema.optionalKey(Events.OperationState),
    before: Schema.optionalKey(
      Ids.OperationId.annotate({ description: "Pagination cursor from nextBefore (op_...)." }),
    ),
    limit: limitUpTo(Runtime.MAX_PAGE_LIMIT, "entries"),
  }),
  success: Runtime.OperationList,
  failure: Refused,
}).annotateMerge(READS);

const OperationDetail = Schema.Struct({
  operation: Runtime.Operation,
  log: Runtime.OperationLog,
});

const operationGet = Tool.make("alloco_operation_get", {
  description: `Get an operation, its steps, and worker output after \`logAfter\` (all output by default; the tail of each step's output, ${MAX_TEXT_CHARS} characters in all). Use alloco_operation_recover if state is \`needs_attention\`.`,
  parameters: Schema.Struct({
    operationId: OperationId,
    logAfter: Schema.optionalKey(
      Runtime.OperationOutputCursor.annotate({
        description: "Return step output after this <step>:<attempt> cursor.",
      }),
    ),
  }),
  success: OperationDetail,
  failure: Refused,
}).annotateMerge(READS);

const operationRecover = Tool.make("alloco_operation_recover", {
  description: `Recover a \`needs_attention\` operation: \`retry\` reruns the failed step, \`abandon\` cancels remaining steps.`,
  parameters: Schema.Struct({
    operationId: OperationId,
    decision: Runtime.OperationRecover.fields.decision,
  }),
  success: changed(Runtime.Operation),
  failure: Refused,
}).annotateMerge(CHANGES);

const backupsList = Tool.make("alloco_backups_list", {
  description: "List backups of a project's volumes, newest first.",
  parameters: Schema.Struct({ projectId: ProjectId }),
  success: Backups.BackupList,
  failure: Refused,
}).annotateMerge(READS);

const backupRestore = Tool.make("alloco_backup_restore", {
  description: `Restore a volume from a completed backup. Servers using it stop, a safety backup is created, and the contents are replaced. Servers restart unless \`keepStopped\` is true. Backups with \`includesManagedFiles\` may restore secret values and require Config write permission on the project. Returns \`operationId\`.`,
  parameters: Schema.Struct({ backupId: BackupId, ...Backups.RestoreRequest.fields }),
  success: changed(Backups.OperationAccepted),
  failure: Refused,
}).annotateMerge(CHANGES);

const backupCreate = Tool.make("alloco_backup_create", {
  description: `Start a volume backup now. If managed files are included, the backup may contain secret values that anyone who downloads it can read. Returns \`operationId\`.`,
  parameters: Schema.Struct({ volumeId: VolumeId }),
  success: changed(Backups.OperationAccepted),
  failure: Refused,
}).annotateMerge(CREATES);

const backupDelete = Tool.make("alloco_backup_delete", {
  description: `Delete a backup and its archive for good.`,
  parameters: Schema.Struct({ backupId: BackupId }),
  success: changed(Schema.Null),
  failure: Refused,
}).annotateMerge(REMOVES);

const buildCreate = Tool.make("alloco_build_create", {
  description: `Build an image from a Git repository Dockerfile using rootless BuildKit. Returns \`operationId\` and \`buildId\`; stream output with alloco_build_log, then deploy with alloco_unit_create or alloco_unit_edit (\`process.buildId\`).`,
  parameters: Schema.Struct({ projectId: ProjectId, ...Builds.BuildCreate.fields }),
  success: changed(Builds.BuildAccepted),
  failure: Refused,
})
  .annotateMerge(CREATES)
  .annotate(Tool.OpenWorld, true);

const BuildParams = { buildId: BuildId };

const buildsList = Tool.make("alloco_builds_list", {
  description: `List a project's builds, newest first: source, commit, state and whether the image is still available. Returns the newest \`limit\` (default ${BUILD_PAGE}); \`more\` says older ones exist.`,
  parameters: Schema.Struct({
    projectId: ProjectId,
    limit: limitUpTo(Runtime.MAX_PAGE_LIMIT, "builds"),
  }),
  success: Schema.Struct({ builds: Builds.BuildList.fields.builds, more: Schema.Boolean }),
  failure: Refused,
}).annotateMerge(READS);

const buildGet = Tool.make("alloco_build_get", {
  description:
    "Get a build's source, resolved commit, state, error, and image. Deploy it with alloco_unit_create or alloco_unit_edit once `imageAvailable` is true.",
  parameters: Schema.Struct(BuildParams),
  success: Builds.Build,
  failure: Refused,
}).annotateMerge(READS);

const buildLog = Tool.make("alloco_build_log", {
  description: `Read build log lines after \`after\` (oldest first, at most ${MAX_LOG_LINES} lines or ${MAX_TEXT_CHARS} characters); pass \`next\` and \`epoch\` to poll. If \`reset\` is true, output restarts from line 1; when \`done\` is true, check final status with alloco_build_get.`,
  parameters: Schema.Struct({
    ...BuildParams,
    after: Schema.optionalKey(
      Builds.BuildLogEntry.fields.seq.annotate({ description: "Return lines after this seq." }),
    ),
    epoch: Schema.optionalKey(
      Builds.BuildLogEpoch.annotate({
        description: "Log epoch from previous response to detect log resets.",
      }),
    ),
  }),
  success: Builds.BuildLog,
  failure: Refused,
}).annotateMerge(READS);

const buildCancel = Tool.make("alloco_build_cancel", {
  description: `Cancel a queued or running build. Returns the build.`,
  parameters: Schema.Struct(BuildParams),
  success: changed(Builds.Build),
  failure: Refused,
}).annotateMerge(REMOVES);

const historyList = Tool.make("alloco_history_list", {
  description:
    "List audit history for a scope (`org:<id>`, `project:<id>`, `unit:<id>`, or `node`), newest first. Pass `nextBefore` as `before` to paginate.",
  parameters: Schema.Struct({
    scope: Runtime.Place.annotate({
      description: "Scope: org:<id>, project:<id>, unit:<id>, or node.",
    }),
    before: Schema.optionalKey(
      Ids.HistoryEntryId.annotate({ description: "Pagination cursor from nextBefore (his_...)." }),
    ),
    limit: limitUpTo(Runtime.MAX_PAGE_LIMIT, "entries"),
  }),
  success: History.HistoryPage,
  failure: Refused,
}).annotateMerge(READS);

/** What a node-wide tool needs: a level of the Node category on `node`, held by a token and its owner alike. */
const needsNode = (level: "read" | "write" | "full") =>
  `Needs Node ${level} on the node (\`node:${level}\`), held by both the token and its owner.`;

const capabilitiesCheck = Tool.make("alloco_capabilities_check", {
  description:
    "Check whether the caller may perform actions, without running them. Each decision is `allow` or `deny`; a `deny` names its `reason` and the `missing` rights (a level of a category on a scope, a membership, or being a person), and `extendUrl` when the token's owner holds them: hand that link to the owner. A token may do only what both it and its owner hold. Node-wide actions take the Node category on `node`: read for `node.health.read`, `node.operations.read` (node-scoped operations and history), `system.read`, `system.builds.read`; write for `recipe.write`, `org.create`, `org.setBudget`, `org.addPortRange`, `org.releasePortRange`, `org.setPortRanges`, `org.setRecipePolicy`, `gateway.reconcile`, `system.builds.update`; full for `node.settings.update`, `org.delete`, `system.update`. `person.*` takes Access on `node`. Only a person signed in may manage tokens or sessions: always `deny` for a token. Before a task needing more than the token holds, build the link with alloco_token_extend_url.",
  parameters: Schema.Struct({ checks: Access.CheckRequest.fields.checks }),
  success: Access.CheckResult,
  failure: Refused,
}).annotateMerge(READS);

const tokenExtendUrl = Tool.make("alloco_token_extend_url", {
  description: `Build the link the token's owner opens to add grants to the token; nothing is granted until they confirm it there. Use it before a task that needs more than the token holds (see what is missing with alloco_capabilities_check first), or after a 403 that carried no \`extendUrl\`. A link cannot give the token more than its owner holds.`,
  parameters: Schema.Struct({
    add: Schema.Array(
      Schema.String.annotate({
        description:
          "`<category>:<level>[:<id>]`: category console, power, data, config, network, access or node; level read, write or full; id an org_, prj_ or unt_ ID, or none for the whole node (node only ever on the whole node).",
      }),
    )
      .check(Schema.isMinLength(1), Schema.isMaxLength(TokenExtension.MAX_ADDITIONS))
      .annotate({ description: "The grants to ask for." }),
    reason: Schema.optionalKey(
      Schema.String.annotate({
        description: `Why, shown to the owner on one line (at most ${TokenExtension.MAX_REASON_LENGTH} characters).`,
      }),
    ),
    tokenId: Schema.optionalKey(
      Ids.TokenId.annotate({ description: "Token ID (tok_...); the calling token if omitted." }),
    ),
  }),
  success: Schema.Struct({ url: Schema.String, next: Schema.String }),
  failure: Refused,
}).annotateMerge(READS);

const nodeStatus = Tool.make("alloco_node_status", {
  description:
    "Get whether the node can run things: `engineUp`, `gatewayUp`, `degraded`, and the CPU (millicores), memory (MiB) and disk (MiB) `headroom` left for new servers, backups and builds (null where unknown; each rounded down to a doubling step, so read each as a least amount), as of `observedAt`. For any member of the node; it names no path, finding or organisation. An organisation's budget may allow less. Use alloco_node_health for the findings, with Node read.",
  success: NodeStatusSnapshot,
  failure: Refused,
}).annotateMerge(READS);

const nodeHealth = Tool.make("alloco_node_health", {
  description: `Get the full node health report: each check's status, findings, and fixes. ${needsNode("read")} A caller refused it can still read alloco_node_status.`,
  success: Catalog.NodeHealthSnapshot,
  failure: Refused,
}).annotateMerge(READS);

export const tools = Toolkit.make(
  overview,
  recipesList,
  recipeGet,
  projectCreate,
  unitGet,
  unitPower,
  consoleSend,
  consoleOutput,
  unitRuns,
  runLogs,
  unitMetrics,
  filesList,
  filesRead,
  filesWrite,
  filesEdit,
  unitCreate,
  unitEdit,
  unitDelete,
  unitRecipe,
  variablesList,
  variablesEdit,
  portsEdit,
  domainsEdit,
  volumesList,
  volumeEdit,
  operationsList,
  operationGet,
  operationRecover,
  backupsList,
  backupCreate,
  backupRestore,
  backupDelete,
  buildCreate,
  buildsList,
  buildGet,
  buildLog,
  buildCancel,
  historyList,
  capabilitiesCheck,
  tokenExtendUrl,
  nodeStatus,
  nodeHealth,
);
