import {
  Access,
  Alerts,
  Backups,
  Builds,
  Catalog,
  Console,
  Events,
  Exec,
  Files,
  Gateway,
  History,
  Ids,
  NodeStatusSnapshot,
  Runtime,
  System,
} from "@alloco/contract";
import { TokenExtension } from "@alloco/contract/pure";
import { Tool, Toolkit } from "effect/ai";
import * as Context from "effect/Context";
import * as Schema from "effect/Schema";

/** Most characters of text (logs, file contents, recipe YAML) one tool result carries. */
export const MAX_TEXT_CHARS = 131_072;
/** Requests one access log read returns, by default and at most: whole, clipped lines fit `MAX_TEXT_CHARS`. */
export const ACCESS_LOG_PAGE = { default: 50, max: 100 } as const;
/** Most console lines one read returns. */
export const MAX_LOG_LINES = 500;
/** Points per metric series returned by default, and at most. */
export const METRIC_POINTS = { default: 60, max: 360 } as const;
/** Builds returned by default. */
export const BUILD_PAGE = 20;
/** Alerts one read returns by default, and at most. */
export const ALERT_PAGE = { default: 20, max: 50 } as const;
/** Most records one domain check reports, and most characters of each one's value or error. */
export const CHECK_BOUNDS = { records: 16, chars: 300 } as const;
/**
 * How long a tool waits for the operation it started, by default and at most. MCP clients commonly
 * give up on a call after a minute.
 */
export const WAIT_MS = { default: 10_000, max: 55_000 } as const;
/** How long a command may run, by default and at most, within the minute MCP clients wait. */
export const EXEC_MS = { default: 30_000, max: WAIT_MS.max } as const;

const changed = <S extends Schema.Top>(result: S) =>
  Schema.Struct({ result, next: Schema.optionalKey(Schema.String) });

const WaitMs = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: WAIT_MS.max })).annotate({
  description: `How long to wait in milliseconds (default ${WAIT_MS.default}, max ${WAIT_MS.max}, 0 to return immediately). Timing out does not cancel the operation.`,
});

/** Parameters of a change that runs as an operation. */
const awaitable = <F extends Schema.Struct.Fields>(fields: F) =>
  Schema.Struct({ ...fields, waitMs: Schema.optionalKey(WaitMs) });

const started = <S extends Schema.Top>(result: S) =>
  Schema.Struct({
    ...changed(result).fields,
    operation: Schema.optionalKey(Runtime.Operation),
  });

const WAITS = "Waits up to `waitMs`. Returns the last observed `operation` if available.";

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

const OrgId = Ids.OrgId.annotate({ description: "Organisation ID (like org_k7m4t9)." });
const UnitId = Ids.UnitId.annotate({ description: "Unit ID (like unt_k7m4t9)." });
const ProjectId = Ids.ProjectId.annotate({ description: "Project ID (like prj_k7m4t9)." });
const OperationId = Ids.OperationId.annotate({ description: "Operation ID (like op_k7m4t9)." });
const VolumeId = Ids.VolumeId.annotate({ description: "Volume ID (like vol_k7m4t9)." });
const BuildId = Ids.BuildId.annotate({ description: "Build ID (like bld_k7m4t9)." });
const BackupId = Ids.BackupId.annotate({ description: "Backup ID (like bak_k7m4t9)." });
const RecipeId = Ids.RecipeId.annotate({ description: "Recipe ID (like rcp_k7m4t9)." });
const RunId = Ids.RunId.annotate({ description: "Run ID (run_...) from alloco_unit_runs." });
const PortId = Ids.PortId.annotate({ description: "Port ID (prt_...) from alloco_unit_get." });
const DomainId = Ids.DomainClaimId.annotate({
  description: "Domain ID (dom_...) from alloco_unit_get.",
});
const ManagedFileId = Ids.ManagedFileId.annotate({
  description: "Managed file ID (mfl_...) from alloco_managed_files_list.",
});

const UnitParams = { unitId: UnitId };

/** Process output reaches agents as plain text: colours and cursor moves only cost tokens. */
const RawParams = {
  raw: Schema.optionalKey(
    Schema.Boolean.annotate({
      description:
        "Keep ANSI escape codes (colours, cursor moves) in the output. By default they are stripped.",
    }),
  ),
};

/** Where a list looks, as the other tools name it: one of these IDs, or `node`. */
const PlaceParams = {
  orgId: Schema.optionalKey(
    OrgId.annotate({
      description: "Include this organisation, its projects and their servers (e.g. org_k7m4t9).",
    }),
  ),
  projectId: Schema.optionalKey(
    ProjectId.annotate({ description: "Include this project and its servers (e.g. prj_k7m4t9)." }),
  ),
  unitId: Schema.optionalKey(UnitId),
  node: Schema.optionalKey(
    Schema.Literal(true).annotate({
      description: "Only node-level entries. Without `node.read` the list is empty.",
    }),
  ),
};
const AT_MOST_ONE_PLACE = "Pass at most one of `orgId`, `projectId`, `unitId` or `node: true`";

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
      revision: Access.Organisation.fields.revision,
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
  openAlerts: Schema.NullOr(
    Schema.Struct({
      count: Schema.Int,
      critical: Schema.Int,
      more: Schema.Boolean.annotate({ description: "`count` is a floor: more are open." }),
    }),
  ),
});

const RecipeSummary = Schema.Struct({
  ...Catalog.Recipe.fields,
  latestRevision: Catalog.RecipeRevisionSummary,
});

/** What a node-wide tool needs: a permission on `node`, held by a token and its owner alike. */
const needsNode = (permission: Access.Permission) =>
  `Needs \`${permission}\` on the node, held by both the token and its owner.`;

const UnitDetail = Schema.Struct({
  unit: Catalog.Unit,
  ports: Catalog.UnitPort.pipe(Schema.Array, Schema.NullOr),
  domains: Gateway.Domain.pipe(Schema.Array, Schema.NullOr),
});

const PathParams = { ...UnitParams, path: Files.FilePath };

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
    "`mkdir` a directory (parents too); `rename` (never replaces `to`); `delete` a file or directory with its contents; `extract` a tar/zip `archive` into a folder; `compress` files and folders of one folder (`sources`) into `archive` without pausing the server (stop it with alloco_operation_cancel), the extension (.tar.gz, .tar.xz, .tar.zst, .zip, .tar) picking the format. `replace` lets extract/compress overwrite.",
});

const ManagedFileSummary = Schema.Struct({
  id: Runtime.ManagedFile.fields.id,
  unitId: Runtime.ManagedFile.fields.unitId,
  target: Runtime.ManagedFile.fields.target,
  executable: Runtime.ManagedFile.fields.executable,
  bytes: Runtime.ManagedFile.fields.bytes,
  large: Runtime.ManagedFile.fields.large,
  revision: Runtime.ManagedFile.fields.revision,
  createdAt: Runtime.ManagedFile.fields.createdAt,
});

const ManagedFilesEdit = Schema.Union([
  op("create", Runtime.ManagedFileCreate.fields),
  op("update", { fileId: ManagedFileId, ...Runtime.ManagedFileUpdate.fields }),
  op("delete", {
    fileId: ManagedFileId,
    revision: Runtime.ManagedFileUpdate.fields.revision,
  }),
]).annotate({
  description:
    "`create` needs an absolute, normalised `target`. `executable` defaults to false. A conflict with another managed file, key patch, reserved volume name or server sharing the volume returns `managed_file_conflict`. For `update` and `delete`, send `fileId` and the last `revision` you read. Update at least one of `content` or `executable`. The target is fixed. Deleting the definition leaves plain files in place and redacts files containing rendered secrets. Bind mounts outside volumes disappear when the container is replaced.",
});

const READINESS =
  '`process.readiness` applies on the next start. Use `{"type":"running"}` (default), `tcp` (connect to `port`), `http` (GET `path` on `port` returns `expectedStatus`, or any 2xx/3xx if omitted), `docker` (healthy HEALTHCHECK) or `console` (output contains `doneLine`). All checks except `running` accept `timeoutSeconds` (5-3600, defaults from alloco_system_starts_get). TCP and HTTP also accept `intervalSeconds` and `probeTimeoutSeconds`. A server waits for each dependency in its `startsAfter` list to be ready. If a dependency times out, the server starts anyway and alloco raises an alert.';

const VariableScope = {
  projectId: Schema.optionalKey(
    ProjectId.annotate({ description: "Shared variables for this project (e.g. prj_k7m4t9)." }),
  ),
  unitId: Schema.optionalKey(
    UnitId.annotate({ description: "Variables set on this server (e.g. unt_k7m4t9)." }),
  ),
};

const SCOPE = "Pass exactly one of `projectId` (variables every unit in it sees) or `unitId`.";

const SafeVariables = Schema.Array(Catalog.Variable);

const PortsEdit = Schema.Union([
  op("add", Catalog.PortCreate.fields),
  op("update", { portId: PortId, ...Catalog.PortUpdate.fields }),
  op("remove", { portId: PortId }),
]).annotate({
  description:
    "`add` a container port (`http` ports carry `http` domains, published TCP or UDP ports `direct` ones; `hostPort` publishes it on the node from the organisation's ranges); `update` publishes, moves or (null) unpublishes it (unpublishing releases its `direct` domains); `remove` deletes it and its domains.",
});

const DomainsEdit = Schema.Union([
  op("claim", Gateway.DomainClaim.fields),
  op("update", { domainId: DomainId, ...Gateway.DomainUpdate.fields }),
  op("retry", { domainId: DomainId }),
  op("verify", { domainId: DomainId }),
  op("release", { domainId: DomainId }),
]).annotate({
  description:
    "`claim` attaches a hostname to a unit port; `update` changes its DNS integration, origin lock, managed DNS settings or routing. Omitted fields stay unchanged. Set `primary: true` on a non-wildcard domain of either kind to use it for `ALLOCO_DOMAIN` on the next start (and for `ALLOCO_URL` if it is an `http` one); with none set, the earliest `http` domain is primary, else the earliest `direct` one. `redirect` (`{ to, status, preservePath }`) makes an `http` domain answer every request with a redirect (apex to www, old name to new), and `routes` (`[{ path: \"/api/*\", portId, stripPrefix }]`, replaced whole, `[]` clears) sends path prefixes to other HTTP ports of the organisation, longest prefix first, the rest staying on the domain's own port; a refused field is named by the problem's `pointer`; `retry` checks the domain's DNS and ownership now (a check that still fails answers normally: read `lastCheck`) and re-syncs its Cloudflare DNS records; `verify` marks the claim verified without proof (needs `node.settings` on the node); `release` removes it. HTTP ports create `http` domains routed over HTTPS (with optional Cloudflare `provisionDns` and `proxied`); published TCP/UDP ports create `direct` domains (`hostname:hostPort`) with DNS-only A/AAAA records managed through a required Cloudflare `dnsIntegrationId` (`originLock`, `proxied`, and `provisionDns: false` are rejected, and `update` only switches integrations or sets `primary`).",
});

const DOMAIN_DIAGNOSTICS = `An \`http\` domain is served once its ownership is verified (\`verification.verifiedAt\`, and \`method\` says how: its TXT record, the organisation's Cloudflare zone, a zone the organisation proved, a domain a node admin approved, or someone holding \`node.settings\`) and its DNS points at this node. \`lastCheck\` holds what the latest DNS check found: a \`summary\`, and per check what it expected, what it found (at most ${CHECK_BOUNDS.records} records, each value cut at ${CHECK_BOUNDS.chars} characters, with \`omitted\` counting the records left out; records marked \`matches: false\` are the stale ones), who answered, and any error (control and text-direction characters DNS published are spelled \`\\u{hex}\`), plus \`warnings\` such as \`origin_lock_unproxied\`. While unverified, \`verification.name\` and \`value\` is the TXT record to publish for this domain, and \`verification.zoneRecord\` the one that proves its whole zone.`;

const DomainVerificationEdit = Schema.Union([
  op("set", Gateway.OrgDomainVerificationUpdate.fields),
  op("revoke_zone", {
    zone: Gateway.ZoneName.annotate({
      description: "A proven zone from alloco_domain_verification_get, such as example.com.",
    }),
  }),
]).annotate({
  description:
    "`set` replaces the organisation's `approvedDomains` (at most 64) with the `revision` you read; removing one unverifies no claim. `revoke_zone` stops trusting a zone the organisation proved, so its claims there need proof again.",
});

const IntegrationId = Ids.IntegrationId.annotate({
  description: "Integration ID (int_...) from alloco_integrations_list.",
});

const IntegrationsEdit = Schema.Union([
  op("create", Gateway.IntegrationCreate.fields),
  op("update", { integrationId: IntegrationId, ...Gateway.IntegrationUpdate.fields }),
  op("test", { integrationId: IntegrationId }),
  op("delete", { integrationId: IntegrationId }),
]).annotate({
  description:
    "`create` connects a service. Set `address` to a Cloudflare zone, Git URL prefix (https://host[/path]), S3 endpoint origin or registry host[:port]. For Discord, omit `address` and pass the webhook URL as `credential`. Credentials are write-only. Use only credentials supplied for this task. Discord always reports problems. Enable `discord.startsAndStops` or `discord.deploys` for more events. New problems ping `discord.pingUsers` and `discord.pingRoles`. For `update`, send the current `revision` and only the fields to change. `test` sends a Discord message (check `discord.lastDelivery`). `delete` removes an unused integration.",
});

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

const OperationDetail = Schema.Struct({
  operation: Runtime.Operation,
  log: Runtime.OperationLog,
});

const AccessHome = Schema.Struct({
  orgId: Schema.optionalKey(OrgId),
  node: Schema.optionalKey(Schema.Literal(true)),
});
const RoleParams = { orgId: OrgId, roleId: Ids.RoleId };

const BuildParams = { buildId: BuildId };

/**
 * What a tool says of an argument it does not take, beside where it was: the arguments it does.
 * Never the value, which may be a secret sent under the wrong name.
 */
const unknownArgument = (name: string, known: ReadonlyArray<string>) =>
  known.length === 0
    ? `Unknown argument: ${name} takes none`
    : `Unknown argument: ${name} takes ${known.join(", ")}`;

/**
 * A tool that refuses any argument it does not take, nested ones included: a misspelled filter
 * would otherwise be dropped and answer as if it was not sent. Its input schema says so with
 * `additionalProperties: false` (Effect's strict mode).
 */
const tool = <
  Name extends string,
  S extends Schema.Top,
  P extends Schema.Struct<Schema.Struct.Fields>,
>(
  name: Name,
  annotations: Context.Context<never>,
  options: { readonly description: string; readonly parameters: P; readonly success: S },
) =>
  Tool.make(name, {
    ...options,
    parameters: options.parameters.annotate({
      messageUnexpectedKey: unknownArgument(name, Object.keys(options.parameters.fields)),
    }),
    failure: Refused,
  })
    .annotateMerge(annotations)
    .annotate(Tool.Strict, true);

/** A tool that takes no argument, and refuses any: Effect's own `EmptyParams`, saying so in words. */
const bare = <Name extends string, S extends Schema.Top>(
  name: Name,
  annotations: Context.Context<never>,
  options: { readonly description: string; readonly success: S },
) =>
  Tool.make(name, {
    ...options,
    parameters: Schema.Record(
      Schema.String,
      Schema.Never.annotate({ message: unknownArgument(name, []) }),
    ),
    failure: Refused,
  })
    .annotateMerge(annotations)
    .annotate(Tool.Strict, true);

/** Every tool, in the order clients list them; `Toolkit.make` keeps one tool of a repeated name. */
export const definitions = [
  bare("alloco_overview", READS, {
    description:
      "Find IDs, wanted and observed server states, and operations in `running` or `needs_attention`. Check each organisation's `recipePolicy`. If `recipesOnly` is true, use a recipe. A null `allowedRecipeIds` allows all recipes. Pass a Cloudflare integration ID from `dnsIntegrations` as `dnsIntegrationId` when configuring domains. For details on `openAlerts`, including the `critical` count, call alloco_alerts_list. Unreadable integrations and alert counts are null.",
    success: Overview,
  }),
  tool("alloco_recipes_list", READS, {
    description:
      "List recipes without YAML. Pass `orgId` to see which ones the organisation allows. Check variables, ports and volumes with alloco_recipe_get, then pass `latestRevision.id` as `recipeRevisionId` to alloco_unit_create.",
    parameters: Schema.Struct({ orgId: Schema.optionalKey(OrgId) }),
    success: Schema.Struct({ recipes: Schema.Array(RecipeSummary) }),
  }),
  tool("alloco_recipe_get", READS, {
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
  }),
  tool("alloco_project_create", CREATES, {
    description: `Create an empty project in an organisation; add volumes with alloco_volume_edit and units with alloco_unit_create. Returns the project.`,
    parameters: Schema.Struct({ orgId: OrgId, ...Catalog.ProjectCreate.fields }),
    success: changed(Catalog.Project),
  }),
  tool("alloco_org_create", CREATES, {
    description: `Create an organisation with its budget (what its servers may hold together; null leaves a resource unlimited). Returns the organisation. ${needsNode("node.orgs")}`,
    parameters: Schema.Struct(Access.OrganisationCreate.fields),
    success: changed(Access.Organisation),
  }),
  tool("alloco_org_budget", CHANGES, {
    description: `Replace an organisation's budget: all three of \`cpuMillis\`, \`memoryMiB\` and \`diskMiB\`, null for unlimited. Send the organisation's \`revision\` from alloco_overview. Returns the organisation. ${needsNode("node.orgs")}`,
    parameters: Schema.Struct({ orgId: OrgId, ...Access.BudgetUpdate.fields }),
    success: changed(Access.Organisation),
  }),
  tool("alloco_port_ranges_list", READS, {
    description:
      "List the public port ranges an organisation may publish on, with the `revision` alloco_port_ranges_set takes.",
    parameters: Schema.Struct({ orgId: OrgId }),
    success: Schema.Struct({
      ranges: Access.Organisation.fields.portRanges,
      revision: Access.Organisation.fields.revision,
    }),
  }),
  tool("alloco_port_ranges_set", CHANGES, {
    description: `Replace all of an organisation's port ranges: send every range it keeps, since one left out is released. Refused if a published port would fall outside them. Returns the organisation. ${needsNode("node.orgs")}`,
    parameters: Schema.Struct({ orgId: OrgId, ...Access.PortRangesSet.fields }),
    success: changed(Access.Organisation),
  }),
  tool("alloco_unit_get", READS, {
    description:
      "Read a server's state, limits, process, mounts, ports and domains. Hidden fields are null. A missing or hidden server returns 404. For HTTP domains check `verification` and `lastCheck` for DNS answers and warnings. For a `waiting` server, `unit.runtime.cause` says `Waiting for its dependencies.` or `Waiting for its turn to start.` Check the servers in `unit.startsAfter` to see which are ready. Check `unit.config.process.readiness` for the startup check and `unit.runtime.readinessProbe` for the last result, if any. Once the check passes, `unit.runtime.ready` stays true for that run and `unit.runtime.readyAt` records when it passed. alloco stops probing once the run is ready.",
    parameters: Schema.Struct(UnitParams),
    success: UnitDetail,
  }),
  tool("alloco_unit_power", CHANGES, {
    description: `Start, stop or restart a server, or cancel its wait for dependencies. Manual starts bypass the automatic start queue. Check readiness and the reason for a wait or failure with alloco_unit_get. Check alloco_alerts_list for problems.`,
    parameters: Schema.Struct({ ...UnitParams, action: Runtime.PowerAction }),
    success: changed(Runtime.PowerActionResult),
  }),
  tool("alloco_console_send", CHANGES, {
    description: `Send a command line to a running unit's console. Returns the command echo's \`seq\`; pass it as \`after\` to alloco_console_output to read replies.`,
    parameters: Schema.Struct({
      ...UnitParams,
      command: Console.ConsoleCommand.fields.command.annotate({
        description: "Command line to write to stdin.",
      }),
    }),
    success: changed(Console.ConsoleCommandSent),
  }),
  tool("alloco_console_output", READS, {
    description: `Read a unit's console lines after \`after\` (oldest first). Read on with \`after\` set to the last line's \`seq\`; \`latestSeq\` is the newest line held, \`truncated\` that lines after the cursor were pruned. To look further back, pass \`before\` set to \`oldestSeq\`: it returns the newest lines before it, and fewer than \`limit\` with \`more\` false means nothing older is kept. At most ${MAX_TEXT_CHARS} characters per call: \`more\` says lines were left out to fit; read on from the last (or, with \`before\`, the oldest) line returned.`,
    parameters: Schema.Struct({
      ...UnitParams,
      after: Schema.optionalKey(
        Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).annotate({
          description: "Return lines after this seq.",
        }),
      ),
      before: Schema.optionalKey(
        Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).annotate({
          description: "Return the newest lines before this seq, to read further back.",
        }),
      ),
      limit: limitUpTo(MAX_LOG_LINES, "lines"),
      ...RawParams,
    }),
    success: Schema.Struct({
      ...Console.ConsoleOutput.fields,
      more: Schema.Boolean.annotate({ description: "Lines were left out to fit this call." }),
    }),
  }),
  tool("alloco_unit_exec", CHANGES, {
    description: `Run one command inside a running unit's container as the unit's user, e.g. to inspect files, processes or a database: \`cmd\` is the program and its arguments, run without a shell (wrap in \`["sh", "-c", "..."]\` for pipes), without a terminal and with no stdin. Returns \`exitCode\`, \`stdout\` and \`stderr\`, each cut to \`maxOutputBytes\` (\`*Truncated\` says so). Past \`timeoutMs\` alloco kills it, best effort, and \`timedOut\` is true; \`killed: false\` then means it may still be running. Refused \`unit_not_running\` unless the unit runs, \`exec_limit\` past 2 at once per unit or 8 per node, and in organisations that only run recipes; recorded in the unit's history without its arguments. Needs \`console.exec\` on the unit, one permission held whole by one role or token grant: the command can read its secrets and change its files.`,
    parameters: Schema.Struct({
      ...UnitParams,
      cmd: Exec.ExecRequest.fields.cmd,
      workdir: Exec.ExecRequest.fields.workdir,
      env: Exec.ExecRequest.fields.env,
      timeoutMs: Schema.optionalKey(
        Schema.Int.check(
          Schema.isBetween({ minimum: Exec.EXEC_BOUNDS.timeoutMs.min, maximum: EXEC_MS.max }),
        ).annotate({
          description: `Milliseconds the command may run (default ${EXEC_MS.default}, at most ${EXEC_MS.max}).`,
        }),
      ),
      maxOutputBytes: Schema.optionalKey(
        Schema.Int.check(
          Schema.isBetween({
            minimum: Exec.EXEC_BOUNDS.outputBytes.min,
            maximum: MAX_TEXT_CHARS / 2,
          }),
        ).annotate({
          description: `Most bytes kept of stdout, and of stderr (default and at most ${MAX_TEXT_CHARS / 2}).`,
        }),
      ),
      ...RawParams,
    }),
    success: changed(Exec.ExecResult),
  }),
  tool("alloco_unit_runs", READS, {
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
  }),
  tool("alloco_run_logs", READS, {
    description: `Read the newest console lines of one run (oldest first), e.g. why a crashed run exited. \`truncated\`: earlier lines were cut; \`available\` false: the console no longer keeps them. At most ${MAX_TEXT_CHARS} characters per call.`,
    parameters: Schema.Struct({
      ...UnitParams,
      runId: RunId,
      limit: limitUpTo(MAX_LOG_LINES, "lines"),
      ...RawParams,
    }),
    success: Runtime.RunLogs,
  }),
  tool("alloco_access_log", READS, {
    description: `Read the HTTP requests the gateway routed to a unit's domains, newest first, one line each: \`time method host+path status duration bytes client-ip\`, credentials in query strings redacted, a line past ${Math.floor(MAX_TEXT_CHARS / ACCESS_LOG_PAGE.max)} characters clipped. Filter by \`since\`/\`until\`, \`status\` (\`404\` or \`5xx\`), \`method\`, \`host\` (a domain, or \`*.example.com\`) and \`path\` (a substring of path and query, ignoring case). Pass \`next\` as \`cursor\` to read older requests; a page may be short, even empty, and still have a \`next\`. The gateway keeps up to 150 MiB for the whole node, and drops a full 25 MiB file after a week. Needs \`console.read\` on the unit.`,
    parameters: Schema.Struct({
      ...UnitParams,
      since: Schema.optionalKey(
        Schema.DateTimeUtcFromString.annotate({
          description: "ISO-8601 UTC: answered at or after.",
        }),
      ),
      until: Schema.optionalKey(
        Schema.DateTimeUtcFromString.annotate({
          description: "ISO-8601 UTC: answered at or before.",
        }),
      ),
      status: Schema.optionalKey(Gateway.AccessLogStatus),
      host: Schema.optionalKey(Gateway.AccessLogHost),
      method: Schema.optionalKey(
        Schema.String.check(Schema.isPattern(/^[A-Za-z]{1,16}$/u)).annotate({
          description: "HTTP method, e.g. `POST`.",
        }),
      ),
      path: Schema.optionalKey(
        Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(512)).annotate({
          description: "Only requests whose path or query holds this, ignoring case.",
        }),
      ),
      limit: limitUpTo(ACCESS_LOG_PAGE.max, `requests (default ${ACCESS_LOG_PAGE.default})`),
      cursor: Schema.optionalKey(Gateway.AccessLogCursor),
    }),
    success: Schema.Struct({
      requests: Schema.Array(Schema.String),
      next: Gateway.AccessLogPage.fields.next,
    }),
  }),
  tool("alloco_unit_metrics", READS, {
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
  }),
  tool("alloco_files_list", READS, {
    description:
      "List entries in a directory inside a unit's volumes (live data on disk, not managed-file definitions). `path` must be absolute inside the container. Entries with `managed` (`readable` or `hidden`) are written by alloco from the unit's managed files before every start: inspect or change their definitions with alloco_managed_files_list, alloco_managed_file_get and alloco_managed_files_edit.",
    parameters: Schema.Struct(PathParams),
    success: Files.FileListing,
  }),
  tool("alloco_files_read", READS, {
    description: `Read up to ${MAX_TEXT_CHARS} bytes from a file in a mounted volume. Returns the octal mode and UTF-8 text or base64 (see \`encoding\`). For a managed file, this reads the rendered copy on disk. Literal files require \`settings.read\`, templates \`secrets.manage\`. Only set \`includeSecrets\` if the task requires the rendered secret. To inspect the source without expanding variables, use alloco_managed_file_get.`,
    parameters: Schema.Struct({
      ...PathParams,
      includeSecrets: Schema.optionalKey(Schema.Boolean).annotate({
        description: "Allow rendered secret values in the result. Defaults to false.",
      }),
    }),
    success: FileText,
  }),
  tool("alloco_files_search", READS, {
    description: `Find a literal text (never a pattern) within the lines of a file of any size in a mounted volume, such as a log too large for alloco_files_read. Returns each match's 1-based \`line\`, the byte \`offset\` where it starts, and its line's \`text\` (a long line is cut around the match: \`clippedBefore\`, \`clippedAfter\`), up to \`limit\` matches (${Files.SEARCH_DEFAULT_LIMIT} by default, ${Files.SEARCH_LIMIT} at most); \`truncated\` means more follow. Binary files are refused (\`path_refused\`). A managed file holding a rendered secret needs \`includeSecrets\`, as for alloco_files_read.`,
    parameters: Schema.Struct({
      ...PathParams,
      query: Files.SearchText,
      caseSensitive: Schema.optionalKey(Schema.Boolean).annotate({
        description: "Match letter case exactly. Defaults to false.",
      }),
      limit: Schema.optionalKey(
        Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: Files.SEARCH_LIMIT })).annotate({
          description: `Most matches to return. Defaults to ${Files.SEARCH_DEFAULT_LIMIT}.`,
        }),
      ),
      includeSecrets: Schema.optionalKey(Schema.Boolean).annotate({
        description: "Allow rendered secret values in the result. Defaults to false.",
      }),
    }),
    success: Files.FileSearch,
  }),
  tool("alloco_files_write", CHANGES, {
    description: `Write or overwrite a live file in a unit's volumes (for declarative files alloco should write before every start, use alloco_managed_files_edit instead; volume edits to a managed path require \`settings.write\` and are overwritten on the next start). \`encoding\` defaults to \`utf8\` (use \`base64\` for binary). Refused (\`stale_revision\`) when the file changed since the read whose \`version\` it passes: read it again and redo the change. Returns the new \`version\`.`,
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
  }),
  tool("alloco_files_edit", CHANGES, {
    description: `Manage live files in a unit's volumes, one \`edit\` per call: mkdir, rename, delete, extract or compress (paths absolute inside the container). mkdir answers \`null\` once done; the others run as an operation and return its \`operationId\`: ${WAITS} Its \`problem\` says why a refused one failed (\`already_exists\` with \`entries\`: retry with \`replace\`). Write contents with alloco_files_write; manage declarative config files written before every start with alloco_managed_files_edit (archives exclude managed paths; moving or deleting a managed path in a volume requires \`settings.write\`, and moving one what reading it does too).`,
    parameters: awaitable({ ...UnitParams, edit: FilesEdit }),
    success: started(Schema.NullOr(Backups.OperationAccepted)),
  }),
  tool("alloco_managed_files_list", READS, {
    description:
      "List a unit's managed files without their `content`: declarative files stored in unit configuration that alloco writes into the container before every start (distinct from live volume files in alloco_files_list). Targets inside a mounted writable volume are written there before every start (and excluded from backups unless the volume enables `includeManagedFiles`); targets outside every volume are bind-mounted read-only. Returns each file's `id`, `target`, `executable`, `bytes`, `large`, and `revision`. Read one file's stored template with alloco_managed_file_get; create, update or delete with alloco_managed_files_edit. Needs `settings.read` on the unit.",
    parameters: Schema.Struct(UnitParams),
    success: Schema.Struct({ files: Schema.Array(ManagedFileSummary) }),
  }),
  tool("alloco_managed_file_get", READS, {
    description: `Get one managed file of a unit with its stored \`content\` (up to ${MAX_TEXT_CHARS} bytes; larger files are refused 413 so edits never write back truncated content — use the CLI or panel for larger ones). \`content\` is always the stored template, never a rendering, so secret variable values never appear in it. Distinct from alloco_files_read, which reads live bytes from a mounted volume. Returns the \`revision\` alloco_managed_files_edit takes. Needs \`settings.read\` on the unit.`,
    parameters: Schema.Struct({ ...UnitParams, fileId: ManagedFileId }),
    success: Runtime.ManagedFile,
  }),
  tool("alloco_managed_files_edit", CHANGES, {
    description: `Create, update or delete one of a unit's managed files per call (declarative config files alloco writes before every start, distinct from live volume writes in alloco_files_write). Returns file metadata without \`content\` (null on delete), including the new \`revision\`. Changes take effect on the unit's next start (restart a running unit with alloco_unit_power). Never put secret values directly in \`content\`: store secrets with alloco_variables_edit (\`kind: "secret"\`) and reference them as \`{{NAME}}\`. \`{{NAME}}\` fills unit variables, project variables, or built-ins (\`ALLOCO_ORG\`, \`ALLOCO_PROJECT\`, \`ALLOCO_SERVER\`, \`ALLOCO_DOMAIN\`, \`ALLOCO_URL\`, \`ALLOCO_PORT_<NAME>\`), or nothing for an unset variable the unit's recipe declares with no default, generated value or requirement, \`\\{{\` escapes a literal \`{{\`, and syntax is checked on save (\`template_error\`); multi-line values only fit a \`{{NAME}}\` on its own line, and variable resolution plus the 4 MiB rendered limit are checked on start. Outside volumes, files are mounted read-only and require memory-backed storage when they contain secrets. Mode is \`0644\` (\`0755\` when \`executable\`), tightened to \`0400\`/\`0500\` when a rendered template uses a secret (group-accessible in shared volumes). Both \`update\` and \`delete\` require the \`revision\` you read and fail \`stale_revision\` if it moved: read again and review before retrying. Needs \`settings.write\` on the unit, and \`secrets.manage\` too where \`content\` names a secret variable.`,
    parameters: Schema.Struct({ ...UnitParams, edit: ManagedFilesEdit }),
    success: changed(Schema.NullOr(ManagedFileSummary)),
  }),
  tool("alloco_unit_create", CREATES, {
    description: `Create a server in a project. For a recipe, pass \`orgId\` to alloco_recipes_list, then supply \`recipeRevisionId\`, the recipe's \`kind\` (default \`game\`) and any required \`values\`. Otherwise use \`kind: app\` with \`process.image\` or a successful build's \`process.buildId\` from this project. You can set limits, mounts (including new volumes), ports, variables and \`startsAfter\`. Returns the unit and an \`operationId\` for setup, or null if none. \`start: true\` requests a start after setup. If setup fails, check the operation and call alloco_unit_get. Early failures can undo creation. If the server remains, check \`unit.setup.error\`. Retry with alloco_unit_recipe (phase \`install\`) for a recipe or alloco_unit_power (action \`start\`) otherwise. ${READINESS} ${WAITS}`,
    parameters: awaitable({ projectId: ProjectId, ...Catalog.UnitCreate.fields }),
    success: started(Catalog.UnitChange),
  }),
  tool("alloco_unit_edit", CHANGES, {
    description: `Edit a server using its \`revision\` from alloco_unit_get. A stale revision returns \`stale_revision\` without changes. Set the name, limits, \`startsAfter\` or complete mount list. In \`process\`, omitted fields keep their values, lists replace whole lists and \`null\` resets a field. To switch recipe revisions, send \`recipeRevisionId\` and any required \`values\` together. They replace the server's own values for those keys. alloco tries to apply limits immediately. Check \`config.pendingRestart\` for changes that need a restart, including process, recipe and mount changes. ${READINESS} ${WAITS}`,
    parameters: awaitable({ ...UnitParams, ...Catalog.UnitUpdate.fields }),
    success: started(Catalog.UnitChange),
  }),
  tool("alloco_unit_delete", REMOVES, {
    description: `Stop and delete a server. Remove it from other servers' \`startsAfter\` lists first. Volumes stay unless setup never finished. In that case alloco also deletes volumes created during setup if no other server or backup needs them. Returns \`operationId\`. ${WAITS}`,
    parameters: awaitable(UnitParams),
    success: started(Backups.OperationAccepted),
  }),
  tool("alloco_unit_recipe", CHANGES, {
    description: `Run a recipe phase. Use \`install\` to retry setup. Both \`update\` and \`reinstall\` back up writable volumes first. Reinstall also deletes the paths in \`wipe\`. alloco stops and restarts other servers writing to these volumes. Repeating the request while it runs returns the same \`operationId\`. ${WAITS}`,
    parameters: awaitable({
      ...UnitParams,
      phase: Schema.Literals(["install", "update", "reinstall"]),
    }),
    success: started(Backups.OperationAccepted),
  }),
  tool("alloco_unit_redeploy", CHANGES, {
    description: `Check the image tag using the organisation's registry credentials. If the digest changed, save it and restart a running server. A stopped server uses the saved digest on its next start. An unchanged digest returns a null \`operationId\` unless \`force\` is set. ${WAITS}`,
    parameters: awaitable({ ...UnitParams, ...Runtime.RedeployRequest.fields }),
    success: started(Runtime.RedeployResult),
  }),
  tool("alloco_variables_list", READS, {
    description: `List environment variables with their \`revision\`. ${SCOPE} Secret values are always null.`,
    parameters: Schema.Struct(VariableScope),
    success: Schema.Struct({ variables: SafeVariables }),
  }),
  tool("alloco_variables_edit", CHANGES, {
    description: `Set or remove environment variables, all or nothing. ${SCOPE} Each edit names the \`revision\` it read (null to create); if any changed since, returns \`stale_revision\` without changes. Units see changes on their next start. Returns the variables, secret values null. Needs \`settings.write\` where they are set for plain variables, \`secrets.manage\` for secrets, and both to turn one into the other.`,
    parameters: Schema.Struct({ ...VariableScope, ...Catalog.VariableEdits.fields }),
    success: changed(SafeVariables),
  }),
  tool("alloco_ports_edit", CHANGES, {
    description: `Add, publish or remove one of a unit's ports per call. A running unit publishes a new port on its next start; moving a published one is refused (\`port_live\`) until it stops. Returns the port (null on remove).`,
    parameters: Schema.Struct({ ...UnitParams, edit: PortsEdit }),
    success: changed(Schema.NullOr(Catalog.UnitPort)),
  }),
  tool("alloco_domains_edit", CHANGES, {
    description: `Claim, update, retry, verify, or release one unit domain per call (\`http\` for HTTP ports, \`direct\` for published TCP/UDP ports). Returns the domain (null on release), with \`next\` saying what an unverified one waits for. ${DOMAIN_DIAGNOSTICS} Inspect domains via alloco_unit_get; find Cloudflare integration IDs via alloco_overview.`,
    parameters: Schema.Struct({ ...UnitParams, edit: DomainsEdit }),
    success: changed(Schema.NullOr(Gateway.Domain)),
  }),
  tool("alloco_domain_verification_get", READS, {
    description:
      "Get how an organisation's domain claims are verified: the domains a node admin approved (exact hostnames, and `*.` suffixes covering every name beneath but not the apex; claims they cover are verified at once without a TXT record), the `zones` it has proven, `zoneRecordValue` (the value of its TXT record at `_alloco-verify.` before a zone's apex, which proves that zone for all its claims), and the `revision` alloco_domain_verification_edit takes (0 until first set).",
    parameters: Schema.Struct({ orgId: OrgId }),
    success: Gateway.OrgDomainVerification,
  }),
  tool("alloco_domain_verification_edit", CHANGES, {
    description: `Change an organisation's domain verification: set the domains approved for it, or revoke a zone it proved. Returns the settings (null on revoke). ${needsNode("node.settings")}`,
    parameters: Schema.Struct({ orgId: OrgId, edit: DomainVerificationEdit }),
    success: changed(Schema.NullOr(Gateway.OrgDomainVerification)),
  }),
  tool("alloco_integrations_list", READS, {
    description:
      "List integrations (cloudflare, git, s3, registry, discord) with their `revision`, without credentials. For Discord, check `discord.lastDelivery` for the last delivery attempt.",
    parameters: Schema.Struct({ orgId: OrgId }),
    success: Schema.Struct({ integrations: Gateway.IntegrationList.fields.integrations }),
  }),
  tool("alloco_integrations_edit", CHANGES, {
    description: `Create, update, test or delete one of an organisation's integrations per call. Returns the integration (null on delete). Needs \`org.manage\` on the organisation, and \`settings.read\` there too to create a Discord one or change its webhook or notifications.`,
    parameters: Schema.Struct({ orgId: OrgId, edit: IntegrationsEdit }),
    success: changed(Schema.NullOr(Gateway.Integration)),
  }).annotate(Tool.OpenWorld, true),
  tool("alloco_volumes_list", READS, {
    description:
      "List a project's volumes with their cap, owner, backup policy, the units mounting them, and `revision`.",
    parameters: Schema.Struct({ projectId: ProjectId }),
    success: Schema.Struct({ volumes: Runtime.VolumeList.fields.volumes }),
  }),
  tool("alloco_volume_edit", CHANGES, {
    description: `Create, re-cap or delete one volume per call. Mount a new volume with alloco_unit_create or alloco_unit_edit. Returns the volume (null on delete).`,
    parameters: Schema.Struct({ edit: VolumeEdit }),
    success: changed(Schema.NullOr(Runtime.Volume)),
  }),
  tool("alloco_operations_list", READS, {
    description: `List visible operations, newest first. Filter by state or scope, or both. ${AT_MOST_ONE_PLACE}. Pass \`nextBefore\` as \`before\` to paginate.`,
    parameters: Schema.Struct({
      ...PlaceParams,
      state: Schema.optionalKey(Events.OperationState),
      before: Schema.optionalKey(
        Ids.OperationId.annotate({ description: "Pagination cursor from nextBefore (op_...)." }),
      ),
      limit: limitUpTo(Runtime.MAX_PAGE_LIMIT, "entries"),
    }),
    success: Runtime.OperationList,
  }),
  tool("alloco_operation_get", READS, {
    description: `Get an operation, its steps, and worker output after \`logAfter\` (all output by default; the tail of each step's output, ${MAX_TEXT_CHARS} characters in all). Use alloco_operation_recover if state is \`needs_attention\`.`,
    parameters: Schema.Struct({
      operationId: OperationId,
      logAfter: Schema.optionalKey(
        Runtime.OperationOutputCursor.annotate({
          description: "Return step output after this <step>:<attempt> cursor.",
        }),
      ),
      ...RawParams,
    }),
    success: OperationDetail,
  }),
  tool("alloco_operation_recover", CHANGES, {
    description: `Recover a \`needs_attention\` operation: \`retry\` reruns the failed step, \`abandon\` cancels remaining steps. Waits up to \`waitMs\` and returns the operation as it is then.`,
    parameters: awaitable({
      operationId: OperationId,
      decision: Runtime.OperationRecover.fields.decision,
    }),
    success: changed(Runtime.Operation),
  }),
  tool("alloco_operation_cancel", CHANGES, {
    description:
      "Stop a running compression. It ends `failed` with the problem code `compression_stopped` and nothing created, or `done` when its archive was there first. Refused for any other operation. Waits up to `waitMs` and returns the operation as it is then.",
    parameters: awaitable({ operationId: OperationId }),
    success: changed(Runtime.Operation),
  }),
  tool("alloco_backups_list", READS, {
    description:
      "List backups of a project's volumes, newest first. Entries of kind `export` and `uploaded` are temporary transfers that expire on their own, not restore points.",
    parameters: Schema.Struct({ projectId: ProjectId }),
    success: Backups.BackupList,
  }),
  tool("alloco_backup_create", CREATES, {
    description: `Start a volume backup now. If managed files are included, the backup may contain secret values that anyone who downloads it can read. Returns \`operationId\`. ${WAITS}`,
    parameters: awaitable({ volumeId: VolumeId }),
    success: started(Backups.OperationAccepted),
  }),
  tool("alloco_backup_restore", CHANGES, {
    description: `Restore a volume from a completed backup. Servers using it stop, a safety backup is created, and the contents are replaced. Servers restart unless \`keepStopped\` is true. Backups with \`includesManagedFiles\` may restore secret values and require \`secrets.manage\` on the project. An \`uploaded\` backup is an archive a person supplied, not a copy alloco took. Returns \`operationId\`. ${WAITS}`,
    parameters: awaitable({ backupId: BackupId, ...Backups.RestoreRequest.fields }),
    success: started(Backups.OperationAccepted),
  }),
  tool("alloco_backup_delete", REMOVES, {
    description: `Delete a backup and its archive for good.`,
    parameters: Schema.Struct({ backupId: BackupId }),
    success: changed(Schema.Null),
  }),
  tool("alloco_build_create", CREATES, {
    description: `Build an image from a Git repository Dockerfile using rootless BuildKit. Returns \`operationId\` and \`buildId\`; stream output with alloco_build_log, then deploy with alloco_unit_create or alloco_unit_edit (\`process.buildId\`). \`args\` are Dockerfile \`ARG\`s, or with \`secret\` BuildKit secrets (\`RUN --mount=type=secret,id=NAME\`) never shown again; to rebuild, name the earlier build in \`argsFrom\` to keep its arguments, secret ones included. ${WAITS}`,
    parameters: awaitable({ projectId: ProjectId, ...Builds.BuildCreate.fields }),
    success: started(Builds.BuildAccepted),
  }).annotate(Tool.OpenWorld, true),
  tool("alloco_builds_list", READS, {
    description: `List a project's builds, newest first: source, commit, state and whether the image is still available. Returns the newest \`limit\` (default ${BUILD_PAGE}); pass \`nextBefore\` as \`before\` to read older ones.`,
    parameters: Schema.Struct({
      projectId: ProjectId,
      before: Schema.optionalKey(
        Ids.BuildId.annotate({ description: "Pagination cursor from nextBefore (bld_...)." }),
      ),
      limit: limitUpTo(Runtime.MAX_PAGE_LIMIT, "builds"),
      deployable: Schema.optionalKey(
        Schema.Boolean.annotate({
          description: "Only successful builds whose image is still on the node.",
        }),
      ),
    }),
    success: Builds.BuildList,
  }),
  tool("alloco_build_get", READS, {
    description:
      "Get a build's source, resolved commit, state, error, and image. Deploy it with alloco_unit_create or alloco_unit_edit once `imageAvailable` is true.",
    parameters: Schema.Struct(BuildParams),
    success: Builds.Build,
  }),
  tool("alloco_build_log", READS, {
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
      ...RawParams,
    }),
    success: Builds.BuildLog,
  }),
  tool("alloco_build_cancel", REMOVES, {
    description: `Cancel a queued or running build. Returns the build. ${WAITS}`,
    parameters: awaitable(BuildParams),
    success: started(Builds.Build),
  }),
  tool("alloco_history_list", READS, {
    description:
      "Read activity (audit log), newest first. Supply exactly one of `orgId`, `projectId`, `unitId` or `node: true`. Pass `nextBefore` as `before` for older entries.",
    parameters: Schema.Struct({
      ...PlaceParams,
      category: Schema.optionalKey(History.HistoryCategory),
      search: Schema.optionalKey(History.HistorySearch),
      person: Schema.optionalKey(History.HistoryPerson),
      before: Schema.optionalKey(
        Ids.HistoryEntryId.annotate({
          description: "Pagination cursor from nextBefore (aud_...).",
        }),
      ),
      limit: limitUpTo(Runtime.MAX_PAGE_LIMIT, "entries"),
    }),
    success: History.HistoryPage,
  }),
  bare("alloco_people_list", READS, {
    description:
      "List accounts on this node to find a personId for alloco_member_grant. Needs `members.read` on the node.",
    success: System.PersonList,
  }),
  tool("alloco_members_list", READS, {
    description:
      "List memberships that apply to or fall within a scope, with the permissions of the roles they hold and the names of the places they are on. Use the membership ID to update or remove one.",
    parameters: Schema.Struct({ scope: Access.Scope }),
    success: Access.MembershipList,
  }),
  tool("alloco_member_grant", CREATES, {
    description:
      "Grant an existing person a role on a scope. Find IDs with alloco_people_list and alloco_roles_list. Both the token and its owner must hold every right granted there.",
    parameters: Access.MembershipGrant,
    success: changed(Access.Membership),
  }),
  tool("alloco_member_update", CHANGES, {
    description:
      "Change a membership's role, move it to another scope, or both. Pass the membershipId from alloco_members_list and only the fields to change.",
    parameters: Schema.Struct({
      membershipId: Ids.MembershipId,
      ...Access.MembershipUpdate.fields,
    }),
    success: changed(Access.Membership),
  }),
  tool("alloco_member_remove", REMOVES, {
    description: "Remove one membership by ID from alloco_members_list. Other memberships remain.",
    parameters: Schema.Struct({ membershipId: Ids.MembershipId }),
    success: changed(Schema.Null),
  }),
  tool("alloco_invites_list", READS, {
    description:
      "List invites and their states, without codes. Pass exactly one of `orgId` or `node: true`.",
    parameters: AccessHome,
    success: Access.InviteList,
  }),
  tool("alloco_invite_create", CREATES, {
    description:
      "Invite someone to a role. To join several places, give distinct projects or servers in one organisation as `scope` and `additionalScopes`. Both the token and its owner must hold every right granted at each place. The code is shown only once.",
    parameters: Access.InviteCreate,
    success: changed(Access.InviteCreated),
  }),
  tool("alloco_invite_withdraw", REMOVES, {
    description: "Withdraw a pending invite by ID from alloco_invites_list, invalidating its code.",
    parameters: Schema.Struct({ inviteId: Ids.InviteId }),
    success: changed(Schema.Null),
  }),
  tool("alloco_roles_list", READS, {
    description:
      "List built-in and custom roles with the permissions they hold, holders and revisions. Pass exactly one of `orgId` or `node: true` for node roles.",
    parameters: AccessHome,
    success: Access.RoleList,
  }),
  tool("alloco_role_create", CREATES, {
    description:
      "Create an organisation role with a name and the permissions it holds; each brings what it includes. An organisation's role holds no permission of the node (`node.*`, `people.*`).",
    parameters: Schema.Struct({ orgId: OrgId, ...Access.RoleInput.fields }),
    success: changed(Access.Role),
  }),
  tool("alloco_role_duplicate", CREATES, {
    description: "Copy an organisation role, including a built-in one, under a new name.",
    parameters: Schema.Struct({ ...RoleParams, ...Access.RoleDuplicate.fields }),
    success: changed(Access.Role),
  }),
  tool("alloco_role_update", CHANGES, {
    description:
      "Replace a custom organisation role's name and permissions for every holder. Send the whole set, and its current `revision` from alloco_roles_list. You may add only what you hold wherever the role is held; what it holds already can stay, held by you or not.",
    parameters: Schema.Struct({ ...RoleParams, ...Access.RoleUpdate.fields }),
    success: changed(Access.Role),
  }),
  tool("alloco_role_delete", REMOVES, {
    description: "Delete an unused custom organisation role by ID from alloco_roles_list.",
    parameters: Schema.Struct(RoleParams),
    success: changed(Schema.Null),
  }),
  tool("alloco_shares_list", READS, {
    description: "List active server shares into and out of an organisation.",
    parameters: Schema.Struct({ orgId: OrgId }),
    success: Access.SharesOverview,
  }),
  tool("alloco_share_create", CREATES, {
    description:
      "Share a server so another organisation's servers can depend on it. Needs `shares.manage` on both the server and the receiving organisation.",
    parameters: Access.ShareCreate,
    success: changed(Access.Share),
  }),
  tool("alloco_share_revoke", REMOVES, {
    description:
      "Revoke a server share by ID from alloco_shares_list. Needs `shares.manage` on the server or the receiving organisation.",
    parameters: Schema.Struct({ shareId: Ids.ShareId }),
    success: changed(Schema.Null),
  }),
  tool("alloco_capabilities_check", READS, {
    description:
      "Check whether the caller may perform actions, without running them. Each decision is `allow` or `deny`; a `deny` names its `reason` and the `missing` rights (a permission on a scope, a membership, or being a person), and `extendUrl` when the token's owner holds them: hand that link to the owner. A token may do only what both it and its owner hold. Granting roles with alloco_member_grant or alloco_invite_create needs `members.manage` (`node.access` on the node) and every permission the role gives on each scope. `role.update` needs `roles.manage` (`node.access` on the node) and, wherever the role is held, only the permissions the edit adds. Node-wide actions take a permission on `node`: `node.read` for `node.health.read`, `node.operations.read` (node-scoped operations, activity and alerts), `system.read`, `system.builds.read`; `node.orgs` for `org.create`, `org.setBudget`, `org.addPortRange`, `org.releasePortRange`, `org.setPortRanges`, `org.setRecipePolicy`; `node.recipes` for `recipe.write`, `system.builds.update`; `node.settings` for `node.settings.update`, `node.alerts.update`, `gateway.reconcile`, `org.setDomainVerification`, `system.update`; `node.orgs.delete` for `org.delete`. `person.*` takes `members.read`, `people.manage` or `people.impersonate` on `node`. Only a signed-in person can reset passwords or manage tokens and sessions. A token can revoke itself. Before a task needing more than the token holds, build the link with alloco_token_extend_url.",
    parameters: Schema.Struct({ checks: Access.CheckRequest.fields.checks }),
    success: Access.CheckResult,
  }),
  tool("alloco_token_extend_url", READS, {
    description: `Build the link the token's owner opens to add grants to the token; nothing is granted until they confirm it there. Use it before a task that needs more than the token holds (see what is missing with alloco_capabilities_check first), or after a 403 that carried no \`extendUrl\`. A link cannot give the token more than its owner holds.`,
    parameters: Schema.Struct({
      add: Schema.Array(
        Schema.String.annotate({
          description:
            "`<permission>[:<id>]`: a permission ID such as `power.control` or `files.read`, as `missing` names it; id an org_, prj_ or unt_ ID, or none for the whole node (`node.*`, `people.*` and `node.access` only ever on the whole node).",
        }),
      )
        .check(Schema.isMinLength(1))
        .annotate({
          description: `The grants to ask for: at most ${TokenExtension.MAX_ADDITIONS}, each counted once.`,
        }),
      reason: Schema.optionalKey(
        Schema.String.annotate({
          description: `Why, shown to the owner on one line (at most ${TokenExtension.MAX_REASON_LENGTH} characters).`,
        }),
      ),
      tokenId: Schema.optionalKey(
        Ids.TokenId.annotate({
          description: "Token ID (like tok_k7m4t9); the calling token if omitted.",
        }),
      ),
    }),
    success: Schema.Struct({ url: Schema.String, next: Schema.String }),
  }),
  bare("alloco_node_status", READS, {
    description:
      "Check `engineUp`, `gatewayUp`, `degraded` and available `headroom` at `observedAt`. CPU (millicores), memory and disk (MiB) are lower bounds or null if unknown. Organisation budgets may be lower. Any member can read this summary. For detailed findings use alloco_node_health (`node.read`).",
    success: NodeStatusSnapshot,
  }),
  bare("alloco_node_health", READS, {
    description: `Get the full node health report: each check's status, findings, and fixes. ${needsNode("node.read")} A caller refused it can still read alloco_node_status.`,
    success: Catalog.NodeHealthSnapshot,
  }),
  bare("alloco_system_builds_get", READS, {
    description: `Get what each Git build gets on this node (CPU, memory, disk, timeout), with its \`revision\`. ${needsNode("node.read")}`,
    success: System.RevisedBuildSettings,
  }),
  tool("alloco_system_builds_set", CHANGES, {
    description: `Replace what each Git build gets on this node: send every setting, with the \`revision\` from alloco_system_builds_get. ${needsNode("node.recipes")}`,
    parameters: Schema.Struct(System.RevisedBuildSettings.fields),
    success: changed(System.RevisedBuildSettings),
  }),
  bare("alloco_system_domains_get", READS, {
    description: `Get the \`dnsResolvers\` this node's domain checks fall back to, with the \`revision\` alloco_system_domains_set takes. ${needsNode("node.settings")}`,
    success: Gateway.DomainSettings,
  }),
  tool("alloco_system_domains_set", CHANGES, {
    description: `Change the \`dnsResolvers\` this node's domain checks fall back to, with the \`revision\` from alloco_system_domains_get. ${needsNode("node.settings")}`,
    parameters: Schema.Struct(Gateway.DomainSettingsUpdate.fields),
    success: changed(Gateway.DomainSettings),
  }),
  tool("alloco_alerts_list", READS, {
    description: `List visible alerts, newest first. These include dependency timeouts (\`dependency_ready_timeout\`), halted crash loops (\`crash_loop_halted\`) failed backups or certificates, and volumes close to their limit (\`volume_near_full\`). An API token warns its owner before it expires (\`token_expiring\`) and once it has (\`token_expired\`), filed on \`person:<id>\`: a token sees only those about itself. ${AT_MOST_ONE_PLACE}. \`state\` defaults to \`open\`. Check \`occurrences\` for repeats and \`acknowledgedAt\` to see if someone acknowledged the alert. Use alloco_alert_update to acknowledge or resolve it. Pass \`nextBefore\` as \`before\` for older alerts (default ${ALERT_PAGE.default}, max ${ALERT_PAGE.max}).`,
    parameters: Schema.Struct({
      ...PlaceParams,
      state: Schema.optionalKey(
        Schema.Literals(["open", "resolved", "all"]).annotate({
          description: "`open` (default), `resolved` or `all`.",
        }),
      ),
      before: Schema.optionalKey(
        Ids.AlertId.annotate({ description: "Pagination cursor from nextBefore (alr_...)." }),
      ),
      limit: limitUpTo(ALERT_PAGE.max, "alerts"),
    }),
    success: Alerts.AlertList,
  }),
  tool("alloco_alert_update", writes({ destructive: false, idempotent: true }), {
    description: `Acknowledge an alert (you saw it; it stays open until its cause ends) or resolve it by hand (a later occurrence raises a new one). Returns the alert as \`result\`. Either needs \`power.control\` where the alert is filed (\`alert.update\` on its \`scope\`), and for an alert on \`node\` \`node.settings\` (\`node.alerts.update\`); reading the alert alone is not enough. An alert on \`person:<id>\` is its owner's to change, signed in rather than through a token.`,
    parameters: Schema.Struct({
      alertId: Ids.AlertId.annotate({ description: "Alert ID (alr_...) from alloco_alerts_list." }),
      action: Schema.Literals(["acknowledge", "resolve"]),
    }),
    success: changed(Alerts.Alert),
  }),
  bare("alloco_system_starts_get", READS, {
    description: `Get how alloco paces the starts it makes on its own, after a reboot, a crash or finding a server stopped that should run: \`maxConcurrentStarts\` servers at once, each holding its turn until ready (a start you ask for never waits), and \`readyTimeoutSeconds\`, how long a start may take to become ready unless the server's own readiness says otherwise. Servers waiting for a turn are \`waiting\` in alloco_unit_get. Returns the \`revision\` alloco_system_starts_set takes. ${needsNode("node.settings")}`,
    success: System.RevisedStartSettings,
  }),
  bare("alloco_system_settings_get", READS, {
    description: `Get how this node runs, with the \`revision\` alloco_system_settings_set takes. \`logLevel\`, \`keepSystemBackups\` and \`nodeName\` (\`null\`: the host's name, \`hostName\`) apply live. \`otlpEndpoint\`, the OTLP headers (write-only: \`hasOtlpHeaders\` says whether any are stored) and the gateway's \`gatewayCpuMillis\` and \`gatewayMemoryMib\` apply on restart: \`pendingRestart\` lists those saved but not running yet, and \`restart\` whether alloco_system_restart can apply them here. ${needsNode("node.settings")}`,
    success: System.NodeSettings,
  }),
  tool("alloco_system_settings_set", CHANGES, {
    description: `Change how this node runs: send the \`revision\` from alloco_system_settings_get and only the settings to change. \`otlpHeaders\` is \`Key=Value\` pairs separated by commas, sealed and never returned: leave it out to keep the stored ones, \`null\` removes them. Use only credentials supplied for this task. A refusal names the field (\`pointer\`) but never echoes its value. Settings that apply on restart are listed in \`pendingRestart\` until alloco_system_restart. ${needsNode("node.settings")}`,
    parameters: Schema.Struct(System.NodeSettingsUpdate.fields),
    success: changed(System.NodeSettings),
  }),
  bare("alloco_system_restart", writes({ destructive: true, idempotent: false }), {
    description: `Restart the node so \`pendingRestart\` settings apply: an updater container recreates it with the release it runs, waits for it to answer ready, and brings it back as it ran before if it does not. The node and its API go away for up to a minute; recreating the gateway drops traffic for a few seconds; servers keep running. Refused (\`update_unsupported\`) on a node install.sh did not make, and (\`update_in_progress\`) while an update or restart runs. Ask before restarting a node others use. ${needsNode("node.settings")}`,
    success: changed(System.SystemRestartStarted),
  }),
  tool("alloco_system_starts_set", CHANGES, {
    description: `Replace how alloco paces its own starts: send both settings (\`maxConcurrentStarts\` 1-64, \`readyTimeoutSeconds\` 5-3600) with the \`revision\` from alloco_system_starts_get. Starts already under way keep their turn. ${needsNode("node.settings")}`,
    parameters: Schema.Struct(System.RevisedStartSettings.fields),
    success: changed(System.RevisedStartSettings),
  }),
] as const;

export const tools = Toolkit.make(...definitions);
