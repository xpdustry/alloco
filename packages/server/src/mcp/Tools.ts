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
  description: `Milliseconds to wait for the operation to end (default ${WAIT_MS.default}, at most ${WAIT_MS.max}, 0 not at all). Running out is no error: the answer holds the operation as it is then.`,
});

/** Parameters of a change that runs as an operation. */
const awaitable = <F extends Schema.Struct.Fields>(fields: F) =>
  Schema.Struct({ ...fields, waitMs: Schema.optionalKey(WaitMs) });

const started = <S extends Schema.Top>(result: S) =>
  Schema.Struct({
    ...changed(result).fields,
    operation: Schema.optionalKey(Runtime.Operation),
  });

const WAITS = "Waits up to `waitMs` for the operation and returns it as `operation`.";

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

/** Where a list looks, as the other tools name it: one of these IDs, or `node`. */
const PlaceParams = {
  orgId: Schema.optionalKey(
    OrgId.annotate({
      description: "Only this organisation's, its projects' and units' (like org_k7m4t9).",
    }),
  ),
  projectId: Schema.optionalKey(
    ProjectId.annotate({ description: "Only this project's and its units' (like prj_k7m4t9)." }),
  ),
  unitId: Schema.optionalKey(UnitId),
  node: Schema.optionalKey(
    Schema.Literal(true).annotate({
      description:
        "Only what belongs to no organisation. Lists only for a caller holding Node read on the node: for any other it is empty, not refused.",
    }),
  ),
};
const AT_MOST_ONE_PLACE = "At most one of `orgId`, `projectId`, `unitId` or `node`";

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

/** What a node-wide tool needs: a level of the Node category on `node`, held by a token and its owner alike. */
const needsNode = (level: "read" | "write" | "full") =>
  `Needs Node ${level} on the node (\`node:${level}\`), held by both the token and its owner.`;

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
    "`mkdir` a directory (parents too); `rename` (never replaces `to`); `delete` a file or directory with its contents; `extract` a tar/zip `archive` into a folder; `compress` a file or folder into `archive`, the extension (.tar.gz, .tar.xz, .tar.zst, .zip, .tar) picking the format. `replace` lets extract/compress overwrite.",
});

const ManagedFileSummary = Schema.Struct({
  id: Runtime.ManagedFile.fields.id,
  unitId: Runtime.ManagedFile.fields.unitId,
  target: Runtime.ManagedFile.fields.target,
  executable: Runtime.ManagedFile.fields.executable,
  templated: Runtime.ManagedFile.fields.templated,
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
    "`create` adds a managed file at an absolute, normalized `target` (default `executable`: false, `templated`: false; refused `managed_file_conflict` if taken by another managed file, a key patch, a reserved volume name, or another unit in a shared volume). `update` changes `content`, `executable`, and/or `templated` of `fileId` (send at least one; fields left out stay; `target` cannot be changed) with the `revision` you read. `delete` stops managing `fileId` with the `revision` you read (if its rendered file in a volume held a secret, alloco redacts it in place; a plain or never-rendered volume file stays on disk; a bind-mounted file outside volumes is unmounted on the next container replacement).",
});

const READINESS =
  '`process.readiness` says when a run counts as ready: `{"type":"running"}` (default: its container runs), `tcp` (`port` accepts a connection), `http` (a GET of `path` on `port` answers `expectedStatus`, else any 2xx or 3xx), `docker` (the image\'s HEALTHCHECK is healthy) or `console` (an output line holds `doneLine`), with optional `timeoutSeconds` (5-3600) and, for tcp and http, `intervalSeconds` and `probeTimeoutSeconds`. It applies from the next start. Units listed in another\'s `startsAfter` wait for it to be ready, not merely running: after its `timeoutSeconds` (default the node\'s start settings, see alloco_system_starts_get) they start anyway and an alert says so.';

const VariableScope = {
  projectId: Schema.optionalKey(
    ProjectId.annotate({ description: "Project ID (like prj_k7m4t9): its shared variables." }),
  ),
  unitId: Schema.optionalKey(
    UnitId.annotate({ description: "Unit ID (like unt_k7m4t9): its own." }),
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
    "`claim` attaches a hostname to a unit port; `update` changes its DNS integration, origin lock, managed DNS settings, or routing (fields left out stay); `redirect` (`{ to, status, preservePath }`) makes an `http` domain answer every request with a redirect (apex to www, old name to new), and `routes` (`[{ path: \"/api/*\", portId, stripPrefix }]`, replaced whole, `[]` clears) sends path prefixes to other HTTP ports of the organisation, longest prefix first, the rest staying on the domain's own port; a refused field is named by the problem's `pointer`; `retry` checks the domain's DNS and ownership now (a check that still fails answers normally: read `lastCheck`) and re-syncs its Cloudflare DNS records; `verify` marks the claim verified without proof (needs Node full on the node); `release` removes it. HTTP ports create `http` domains routed over HTTPS (with optional Cloudflare `provisionDns` and `proxied`); published TCP/UDP ports create `direct` domains (`hostname:hostPort`) with DNS-only A/AAAA records managed through a required Cloudflare `dnsIntegrationId` (`originLock`, `proxied`, and `provisionDns: false` are rejected, and `update` only switches integrations).",
});

const DOMAIN_DIAGNOSTICS = `An \`http\` domain is served once its ownership is verified (\`verification.verifiedAt\`, and \`method\` says how: its TXT record, the organisation's Cloudflare zone, a zone the organisation proved, a domain a node admin approved, or someone holding Node full) and its DNS points at this node. \`lastCheck\` holds what the latest DNS check found: a \`summary\`, and per check what it expected, what it found (at most ${CHECK_BOUNDS.records} records, each value cut at ${CHECK_BOUNDS.chars} characters, with \`omitted\` counting the records left out; records marked \`matches: false\` are the stale ones), who answered, and any error (control and text-direction characters DNS published are spelled \`\\u{hex}\`), plus \`warnings\` such as \`origin_lock_unproxied\`. While unverified, \`verification.name\` and \`value\` is the TXT record to publish for this domain, and \`verification.zoneRecord\` the one that proves its whole zone.`;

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
    "`create` an integration; `update` one (send its `revision`; fields left out stay); `test` sends a test message through a discord one (read `discord.lastDelivery` in the answer); `delete` one nothing uses. `address` is the zone for cloudflare, the `https://host[/path]` prefix for git, the endpoint origin for s3; discord takes none, its webhook URL is the `credential`, and it sends the organisation's problems, plus `discord.startsAndStops` and `discord.deploys` when turned on; a new problem pings the Discord IDs in `discord.pingUsers` and `discord.pingRoles`. `credential` is write-only: only send one the user gave you for this.",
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
      "List all visible organisations, projects, and units with wanted/observed states, plus running or needs_attention operations. Call this first to discover IDs. Each organisation's `recipePolicy` says what its servers may run: with `recipesOnly`, only recipe servers (no image, process or build); `allowedRecipeIds` null means every recipe (alloco_recipes_list with its `orgId` lists them). `dnsIntegrations` are its Cloudflare integrations (null if unreadable), whose `id` domains take as `dnsIntegrationId`. `openAlerts` counts the open alerts the caller can see, `critical` of them critical (null if unreadable): when it is not 0, read them with alloco_alerts_list.",
    success: Overview,
  }),
  tool("alloco_recipes_list", READS, {
    description:
      "List the recipes servers can be created from, without their YAML; with `orgId`, only those that organisation may run. Pass a recipe's `latestRevision.id` as `recipeRevisionId` to alloco_unit_create; read its YAML (variables, ports, volumes it expects) with alloco_recipe_get.",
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
    description: `Create an organisation with its budget (what its servers may hold together; null leaves a resource unlimited). Returns the organisation. ${needsNode("write")}`,
    parameters: Schema.Struct(Access.OrganisationCreate.fields),
    success: changed(Access.Organisation),
  }),
  tool("alloco_org_budget", CHANGES, {
    description: `Replace an organisation's budget: all three of \`cpuMillis\`, \`memoryMiB\` and \`diskMiB\`, null for unlimited. Send the organisation's \`revision\` from alloco_overview. Returns the organisation. ${needsNode("write")}`,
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
    description: `Replace all of an organisation's port ranges: send every range it keeps, since one left out is released. Refused if a published port would fall outside them. Returns the organisation. ${needsNode("write")}`,
    parameters: Schema.Struct({ orgId: OrgId, ...Access.PortRangesSet.fields }),
    success: changed(Access.Organisation),
  }),
  tool("alloco_unit_get", READS, {
    description:
      "Get a unit's state, runtime cause, limits, process, mounts, ports, and domains (each null if unreadable). An `http` domain carries its `verification` and the latest DNS check as `lastCheck`: what it expected, found, who answered, and warnings (see alloco_domains_edit). Readiness: `unit.config.process.readiness` is the check that decides when a run counts as ready (`running` by default); `unit.runtime.ready` says the current run passed it, at `readyAt` (a new run starts unready), and `readinessProbe` is the check's last answer (`at`, `ok`, `detail`; null when it needs none or has had none). A unit with `observedState` `waiting` says why in `runtime.cause`: it waits for the units it starts after to be ready, or for its turn (\"Waiting for its turn to start.\"). Returns 404 if missing or hidden.",
    parameters: Schema.Struct(UnitParams),
    success: UnitDetail,
  }),
  tool("alloco_unit_power", CHANGES, {
    description: `Start, stop, or restart a unit, or cancel its wait on the units it starts after. Starts run asynchronously; check state, readiness and cause with alloco_unit_get, and alloco_alerts_list for what alloco gave up on. A start you ask for never queues behind the node's automatic ones.`,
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
  }),
  tool("alloco_unit_exec", CHANGES, {
    description: `Run one command inside a running unit's container as the unit's user, e.g. to inspect files, processes or a database: \`cmd\` is the program and its arguments, run without a shell (wrap in \`["sh", "-c", "..."]\` for pipes), without a terminal and with no stdin. Returns \`exitCode\`, \`stdout\` and \`stderr\`, each cut to \`maxOutputBytes\` (\`*Truncated\` says so). Past \`timeoutMs\` alloco kills it, best effort, and \`timedOut\` is true; \`killed: false\` then means it may still be running. Refused \`unit_not_running\` unless the unit runs, \`exec_limit\` past 2 at once per unit or 8 per node, and in organisations that only run recipes; recorded in the unit's history without its arguments. Needs console write, data write and config write on the unit: the command can read its secrets and change its files.`,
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
    }),
    success: Runtime.RunLogs,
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
    description: `Read a live file of up to ${MAX_TEXT_CHARS} bytes from a server's volumes, including its octal mode. Returns UTF-8 text or base64 for binary files; see \`encoding\`. For entries marked \`managed\`, this reads the rendered file on disk (literal files need Config read; templated files need Config write / \`secret.reveal\`). A managed file alloco rendered a secret into is refused unless \`includeSecrets\` is true, so a secret never lands in a transcript unasked. To read a managed file's stored template or literal source without secrets, use alloco_managed_file_get.`,
    parameters: Schema.Struct({
      ...PathParams,
      includeSecrets: Schema.optionalKey(Schema.Boolean).annotate({
        description:
          "Read a managed file even though alloco rendered a secret into it. Default false.",
      }),
    }),
    success: FileText,
  }),
  tool("alloco_files_write", CHANGES, {
    description: `Write or overwrite a live file in a unit's volumes (for declarative files alloco should write before every start, use alloco_managed_files_edit instead; volume edits to a managed path require Config write and are overwritten on the next start). \`encoding\` defaults to \`utf8\` (use \`base64\` for binary). Refused (\`stale_revision\`) when the file changed since the read whose \`version\` it passes: read it again and redo the change. Returns the new \`version\`.`,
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
    description: `Manage live files in a unit's volumes, one \`edit\` per call: mkdir, rename, delete, extract or compress (paths absolute inside the container). mkdir answers \`null\` once done; the others run as an operation and return its \`operationId\`: ${WAITS} Its \`problem\` says why a refused one failed (\`already_exists\` with \`entries\`: retry with \`replace\`). Write contents with alloco_files_write; manage declarative config files written before every start with alloco_managed_files_edit (archives exclude managed paths, and moving or deleting a managed path in a volume requires Config write).`,
    parameters: awaitable({ ...UnitParams, edit: FilesEdit }),
    success: started(Schema.NullOr(Backups.OperationAccepted)),
  }),
  tool("alloco_managed_files_list", READS, {
    description:
      "List a unit's managed files without their `content`: declarative files stored in unit configuration that alloco writes into the container before every start (distinct from live volume files in alloco_files_list). Targets inside a mounted writable volume are written there before every start (and excluded from backups unless the volume enables `includeManagedFiles`); targets outside every volume are bind-mounted read-only. Returns each file's `id`, `target`, `executable`, `templated`, `bytes`, `large`, and `revision`. Read one file's stored template or literal text with alloco_managed_file_get; create, update or delete with alloco_managed_files_edit. Needs Config read (`config:read`) on the unit.",
    parameters: Schema.Struct(UnitParams),
    success: Schema.Struct({ files: Schema.Array(ManagedFileSummary) }),
  }),
  tool("alloco_managed_file_get", READS, {
    description: `Get one managed file of a unit with its stored \`content\` (up to ${MAX_TEXT_CHARS} bytes; larger files are refused 413 so edits never write back truncated content — use the CLI or panel for larger ones). \`content\` is always the stored template or literal text, never a rendering, so secret variable values never appear in it. Distinct from alloco_files_read, which reads live bytes from a mounted volume. Returns the \`revision\` alloco_managed_files_edit takes. Needs Config read (\`config:read\`) on the unit.`,
    parameters: Schema.Struct({ ...UnitParams, fileId: ManagedFileId }),
    success: Runtime.ManagedFile,
  }),
  tool("alloco_managed_files_edit", CHANGES, {
    description: `Create, update or delete one of a unit's managed files per call (declarative config files alloco writes before every start, distinct from live volume writes in alloco_files_write). Returns file metadata without \`content\` (null on delete), including the new \`revision\`. Changes take effect on the unit's next start (restart a running unit with alloco_unit_power). Never put secret values directly in \`content\`: store secrets with alloco_variables_edit (\`kind: "secret"\`) and reference them as \`{{NAME}}\` with \`templated: true\`. When \`templated\` is true, \`{{NAME}}\` fills unit variables, project variables, or built-ins (\`ALLOCO_SERVER\`, \`ALLOCO_PROJECT\`, \`ALLOCO_DOMAIN\`, \`ALLOCO_URL\`, \`ALLOCO_PORT_<NAME>\`), or nothing for an unset variable the unit's recipe declares with no default, generated value or requirement, \`{{{{\` escapes a literal \`{{\`, and syntax is checked on save (\`template_error\`); multi-line values only fit a \`{{NAME}}\` on its own line, and variable resolution plus the 4 MiB rendered limit are checked on start. Outside volumes, files are mounted read-only and require memory-backed storage when they contain secrets. Mode is \`0644\` (\`0755\` when \`executable\`), tightened to \`0400\`/\`0500\` when a rendered template uses a secret (group-accessible in shared volumes). Both \`update\` and \`delete\` require the \`revision\` you read and fail \`stale_revision\` if it moved: read again and review before retrying. Needs Config write (\`config:write\`) on the unit.`,
    parameters: Schema.Struct({ ...UnitParams, edit: ManagedFilesEdit }),
    success: changed(Schema.NullOr(ManagedFileSummary)),
  }),
  tool("alloco_unit_create", CREATES, {
    description: `Create a unit in a project with its process or recipe revision, limits, mounts (new volumes too), ports, variables and start order (\`startsAfter\`), all or nothing; \`start\` starts it once ready. ${READINESS} Apps run either a registry \`image\` or a succeeded \`buildId\`, never both; a server made from a recipe takes a \`recipeRevisionId\` from alloco_recipes_list (pass the organisation's \`orgId\`: an organisation whose \`recipePolicy\` in alloco_overview is \`recipesOnly\` runs nothing else) and the \`kind\` its YAML names, \`game\` when it names none. Returns the unit and the \`operationId\` preparing it (null when nothing runs). ${WAITS}`,
    parameters: awaitable({ projectId: ProjectId, ...Catalog.UnitCreate.fields }),
    success: started(Catalog.UnitChange),
  }),
  tool("alloco_unit_edit", CHANGES, {
    description: `Edit a server's name, limits, process, recipe revision, start order or full mount list. Send the \`revision\` from alloco_unit_get. If the server changed, returns \`stale_revision\` without changes. \`process\` changes only the fields you send (lists replace whole; \`null\` resets one), so \`{"image": …}\` keeps cmd, user and tmpfs. Limits apply immediately. Process, recipe and mount changes apply on the next restart (\`config.pendingRestart\`). A move to another revision takes \`values\` for the variables that revision declares and needs, saved with it or not at all; they replace the server's own values for those keys. ${READINESS} ${WAITS}`,
    parameters: awaitable({ ...UnitParams, ...Catalog.UnitUpdate.fields }),
    success: started(Catalog.UnitChange),
  }),
  tool("alloco_unit_delete", REMOVES, {
    description: `Stop and delete a unit as an operation; its volumes stay. Refused while other units start after it. Returns \`operationId\`. ${WAITS}`,
    parameters: awaitable(UnitParams),
    success: started(Backups.OperationAccepted),
  }),
  tool("alloco_unit_recipe", CHANGES, {
    description: `Run the recipe of a unit made from one: \`install\`, \`update\` (a safety backup of each writable volume first), or \`reinstall\` (safety backups, then the recipe's wipe set is deleted). Other units writing to its volumes are stopped and started again. Returns \`operationId\`; repeating it while it runs returns the same one. ${WAITS}`,
    parameters: awaitable({
      ...UnitParams,
      phase: Schema.Literals(["install", "update", "reinstall"]),
    }),
    success: started(Backups.OperationAccepted),
  }),
  tool("alloco_unit_redeploy", CHANGES, {
    description: `Ask the registry for a unit's image tag again, with its organisation's registry credentials, and restart a running unit on the digest it names now. Nothing restarts when the digest is the one the unit runs, unless \`force\`; then \`operationId\` is null. A stopped unit gets the new digest at its next start. ${WAITS}`,
    parameters: awaitable({ ...UnitParams, ...Runtime.RedeployRequest.fields }),
    success: started(Runtime.RedeployResult),
  }),
  tool("alloco_variables_list", READS, {
    description: `List environment variables with their \`revision\`. ${SCOPE} Secret values are always null.`,
    parameters: Schema.Struct(VariableScope),
    success: Schema.Struct({ variables: SafeVariables }),
  }),
  tool("alloco_variables_edit", CHANGES, {
    description: `Set or remove environment variables, all or nothing. ${SCOPE} Each edit names the \`revision\` it read (null to create); if any changed since, returns \`stale_revision\` without changes. Units see changes on their next start. Returns the variables, secret values null.`,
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
    description: `Change an organisation's domain verification: set the domains approved for it, or revoke a zone it proved. Returns the settings (null on revoke). ${needsNode("full")}`,
    parameters: Schema.Struct({ orgId: OrgId, edit: DomainVerificationEdit }),
    success: changed(Schema.NullOr(Gateway.OrgDomainVerification)),
  }),
  tool("alloco_integrations_list", READS, {
    description:
      "List an organisation's integrations (cloudflare, git, s3, registry, discord) with their `revision`. Credentials are never returned; a discord one says how its last delivery went.",
    parameters: Schema.Struct({ orgId: OrgId }),
    success: Schema.Struct({ integrations: Gateway.IntegrationList.fields.integrations }),
  }),
  tool("alloco_integrations_edit", CHANGES, {
    description: `Create, update, test or delete one of an organisation's integrations per call. Returns the integration (null on delete).`,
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
    description: `List visible operations, newest first, optionally only those of one place and in one state. ${AT_MOST_ONE_PLACE}; none lists all. Pass \`nextBefore\` as \`before\` to paginate.`,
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
    description: `Restore a volume from a completed backup. Servers using it stop, a safety backup is created, and the contents are replaced. Servers restart unless \`keepStopped\` is true. Backups with \`includesManagedFiles\` may restore secret values and require Config write permission on the project. An \`uploaded\` backup is an archive a person supplied, not a copy alloco took. Returns \`operationId\`. ${WAITS}`,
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
          description: "Only builds a server can run: succeeded, their image still on the node.",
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
      "List activity (the audit log) of one place, newest first: exactly one of `orgId`, `projectId`, `unitId` or `node`. Pass `nextBefore` as `before` to paginate.",
    parameters: Schema.Struct({
      ...PlaceParams,
      category: Schema.optionalKey(History.HistoryCategory),
      search: Schema.optionalKey(History.HistorySearch),
      before: Schema.optionalKey(
        Ids.HistoryEntryId.annotate({
          description: "Pagination cursor from nextBefore (aud_...).",
        }),
      ),
      limit: limitUpTo(Runtime.MAX_PAGE_LIMIT, "entries"),
    }),
    success: History.HistoryPage,
  }),
  tool("alloco_capabilities_check", READS, {
    description:
      "Check whether the caller may perform actions, without running them. Each decision is `allow` or `deny`; a `deny` names its `reason` and the `missing` rights (a level of a category on a scope, a membership, or being a person), and `extendUrl` when the token's owner holds them: hand that link to the owner. A token may do only what both it and its owner hold. Node-wide actions take the Node category on `node`: read for `node.health.read`, `node.operations.read` (node-scoped operations, activity and alerts), `system.read`, `system.builds.read`; write for `node.alerts.update`, `recipe.write`, `org.create`, `org.setBudget`, `org.addPortRange`, `org.releasePortRange`, `org.setPortRanges`, `org.setRecipePolicy`, `gateway.reconcile`, `system.builds.update`; full for `node.settings.update`, `org.setDomainVerification`, `org.delete`, `system.update`. `person.*` takes Access on `node`. Only a person signed in may manage tokens or sessions: always `deny` for a token. Before a task needing more than the token holds, build the link with alloco_token_extend_url.",
    parameters: Schema.Struct({ checks: Access.CheckRequest.fields.checks }),
    success: Access.CheckResult,
  }),
  tool("alloco_token_extend_url", READS, {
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
        Ids.TokenId.annotate({
          description: "Token ID (like tok_k7m4t9); the calling token if omitted.",
        }),
      ),
    }),
    success: Schema.Struct({ url: Schema.String, next: Schema.String }),
  }),
  bare("alloco_node_status", READS, {
    description:
      "Get whether the node can run things: `engineUp`, `gatewayUp`, `degraded`, and the CPU (millicores), memory (MiB) and disk (MiB) `headroom` left for new servers, backups and builds (null where unknown; each rounded down to a doubling step, so read each as a least amount), as of `observedAt`. For any member of the node; it names no path, finding or organisation. An organisation's budget may allow less. Use alloco_node_health for the findings, with Node read.",
    success: NodeStatusSnapshot,
  }),
  bare("alloco_node_health", READS, {
    description: `Get the full node health report: each check's status, findings, and fixes. ${needsNode("read")} A caller refused it can still read alloco_node_status.`,
    success: Catalog.NodeHealthSnapshot,
  }),
  bare("alloco_system_builds_get", READS, {
    description: `Get what each Git build gets on this node (CPU, memory, disk, timeout), with its \`revision\`. ${needsNode("read")}`,
    success: System.RevisedBuildSettings,
  }),
  tool("alloco_system_builds_set", CHANGES, {
    description: `Replace what each Git build gets on this node: send every setting, with the \`revision\` from alloco_system_builds_get. ${needsNode("write")}`,
    parameters: Schema.Struct(System.RevisedBuildSettings.fields),
    success: changed(System.RevisedBuildSettings),
  }),
  bare("alloco_system_domains_get", READS, {
    description: `Get the \`dnsResolvers\` this node's domain checks fall back to, with the \`revision\` alloco_system_domains_set takes. ${needsNode("full")}`,
    success: Gateway.DomainSettings,
  }),
  tool("alloco_system_domains_set", CHANGES, {
    description: `Change the \`dnsResolvers\` this node's domain checks fall back to, with the \`revision\` from alloco_system_domains_get. ${needsNode("full")}`,
    parameters: Schema.Struct(Gateway.DomainSettingsUpdate.fields),
    success: changed(Gateway.DomainSettings),
  }),
  tool("alloco_alerts_list", READS, {
    description: `List alerts, conditions alloco noticed that a person should look at: a unit that started without its dependency ready (\`dependency_ready_timeout\`), a crash loop alloco halted (\`crash_loop_halted\`), a failed backup or certificate. Only those on scopes the caller can read, newest first; \`state\` is \`open\` unless you ask for \`resolved\` or \`all\`. An open alert counts repeats in \`occurrences\`; \`acknowledgedAt\` says someone saw it. Returns the newest \`limit\` (default ${ALERT_PAGE.default}, at most ${ALERT_PAGE.max}); pass \`nextBefore\` as \`before\` to read older ones. Check it after a start or a node reboot. Act on one with alloco_alert_update. ${AT_MOST_ONE_PLACE} narrows them to one place.`,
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
    description: `Acknowledge an alert (you saw it; it stays open until its cause ends) or resolve it by hand (a later occurrence raises a new one). Returns the alert as \`result\`. Either needs Power write where the alert is filed (\`alert.update\` on its \`scope\`), and for an alert on \`node\` Node write (\`node.alerts.update\`); reading the alert alone is not enough.`,
    parameters: Schema.Struct({
      alertId: Ids.AlertId.annotate({ description: "Alert ID (alr_...) from alloco_alerts_list." }),
      action: Schema.Literals(["acknowledge", "resolve"]),
    }),
    success: changed(Alerts.Alert),
  }),
  bare("alloco_system_starts_get", READS, {
    description: `Get how alloco paces the starts it makes on its own, after a reboot, a crash or finding a server stopped that should run: \`maxConcurrentStarts\` servers at once, each holding its turn until ready (a start you ask for never waits), and \`readyTimeoutSeconds\`, how long a start may take to become ready unless the server's own readiness says otherwise. Servers waiting for a turn are \`waiting\` in alloco_unit_get. Returns the \`revision\` alloco_system_starts_set takes. ${needsNode("full")}`,
    success: System.RevisedStartSettings,
  }),
  tool("alloco_system_starts_set", CHANGES, {
    description: `Replace how alloco paces its own starts: send both settings (\`maxConcurrentStarts\` 1-64, \`readyTimeoutSeconds\` 5-3600) with the \`revision\` from alloco_system_starts_get. Starts already under way keep their turn. ${needsNode("full")}`,
    parameters: Schema.Struct(System.RevisedStartSettings.fields),
    success: changed(System.RevisedStartSettings),
  }),
] as const;

export const tools = Toolkit.make(...definitions);
