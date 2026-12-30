/** Every tool, in the order clients list them. */
import {
  Files,
  Ids,
  OverviewQuery,
  Printable,
  Routes,
  RunLogQueries,
  Runtime,
  TokenExtension,
} from "@alloco/contract";
import { Toolkit } from "effect/ai";
import * as Arr from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { Base64 } from "effect/encoding";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";

import { type Fields, type Json, MAX_ANSWER, holdsSecret, send } from "./Endpoints.ts";
import { refusalOf, refused } from "./Refused.ts";
import { type Node, actions, custom, edits, tool } from "./ToolBuilder.ts";

const call = <A, E, R>(request: Effect.Effect<A, E, R>) =>
  Effect.catch(request, (error) => Effect.flatMap(refusalOf(error), Effect.fail));

/** Answers several reads as one, and names those the caller may not make. */
const together = (node: Node, routes: Arr.NonEmptyReadonlyArray<Routes.Route>, args: Json) =>
  Effect.forEach(
    routes,
    (route, index) =>
      send(node.http, route, args).pipe(
        Effect.catchIf(
          ({ status }) => index > 0 && (status === 403 || status === 404),
          () => Effect.succeed({ unreadable: [route] }),
        ),
      ),
    { concurrency: 3 },
  ).pipe(
    Effect.map((answers): Json => {
      const unreadable = answers.flatMap((answer) =>
        isUnreadable(answer) ? answer.unreadable : [],
      );
      return {
        ...Object.assign({}, ...answers),
        ...(unreadable.length === 0 ? {} : { unreadable }),
      };
    }),
  );
const isUnreadable = Schema.is(Schema.Struct({ unreadable: Schema.Array(Schema.String) }));
const encodeOverview = Schema.encodeEffect(OverviewQuery.Overview);
const encodeMetrics = Schema.encodeEffect(Runtime.UnitMetrics);
const encodeManagedFile = Schema.encodeEffect(Runtime.ManagedFile);

const includeSecrets: Fields = {
  includeSecrets: Schema.optionalKey(Schema.Boolean).annotate({
    description: "Include rendered secrets (default false).",
  }),
};

const Encoding = Schema.optionalKey(Schema.Literals(["utf8", "base64"]));
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const MAX_FILE = MAX_ANSWER / 2;
/** Points of each metric series a tool answers with. */
const POINTS = 60;

const tokenOf = Effect.fnUntraced(function* ({ api }: Node, tokenId: Ids.TokenId | undefined) {
  const id = tokenId ?? (yield* call(api.auth.me())).tokenId;
  return (
    id ??
    (yield* refused(
      400,
      "This MCP server runs on a person's session, not a token. Pass the `tokenId` to extend.",
    ))
  );
});

const additionOf = (text: string) => {
  const addition = TokenExtension.parseAddition(text);
  return addition === undefined
    ? refused(
        400,
        `Invalid grant \`${Printable.escape(text)}\`.`,
        TokenExtension.misplaced(text) ??
          "Each grant is `<permission>[:<id>]`: a permission such as `power.control`, and an org_, prj_ or unt_ ID, or none for the whole node.",
      )
    : Effect.succeed(addition);
};

const VARIABLES = "Pass `unitId`, or `projectId` for shared project variables.";
const HOME = "Pass `orgId`, or omit for node roles.";

const definitions = [
  custom(
    "alloco_overview",
    "read",
    "List organisations, projects, servers, Cloudflare zones, active operations and open alerts. Start here.",
    {},
    function* ({ api }) {
      return yield* call(OverviewQuery.overview(api)).pipe(
        Effect.flatMap(encodeOverview),
        Effect.orDie,
      );
    },
  ),
  tool("alloco_recipes_list", "read", ["catalog.listRecipes"], {
    description:
      "List recipes, or pass `organisationId` for allowed ones. Use `latestRevision.id` as `recipeRevisionId`.",
    omit: ["yaml"],
  }),
  tool("alloco_recipe_get", "read", ["catalog.getRecipeRevision", "catalog.getRecipe"], {
    description: "Get a recipe and the YAML of its latest revision, or of `revisionId`.",
  }),
  tool("alloco_org_get", "read", ["access.getOrganisation"], {
    description: "Get an organisation's budget, recipe policy, port ranges and `revision`.",
  }),
  tool("alloco_project_create", "create", ["catalog.createProject"], {
    description: "Create a project in an organisation.",
  }),

  custom(
    "alloco_unit_get",
    "read",
    "Get a server's state, settings, mounts, ports and domains.",
    { unitId: Ids.UnitId },
    function* (node, args) {
      return yield* together(
        node,
        ["catalog.getUnit", "catalog.listPorts", "gateway.listDomains"],
        args,
      );
    },
  ),
  tool("alloco_unit_create", "create", ["catalog.createUnit"], {
    description:
      "Create a server from `recipeRevisionId` (with its `kind` and `values`), or from `process.image` or `process.buildId` with `kind: app`. `start: true` starts it after setup. Retry failed setup with `alloco unit install`.",
  }),
  tool("alloco_unit_edit", "change", ["catalog.updateUnit"], {
    description:
      "Edit a server using its `revision`. Omitted fields stay, lists replace whole, null resets. Restart via alloco_unit_power when `config.pendingRestart` is true.",
  }),
  tool("alloco_unit_delete", "change", ["catalog.deleteUnit"], {
    description: "Stop and delete a server. Volumes stay.",
  }),
  actions(
    "alloco_unit_power",
    "action",
    {
      start: "runtime.startUnit",
      stop: "runtime.stopUnit",
      restart: "runtime.restartUnit",
      cancel_wait: "runtime.cancelUnitWait",
    },
    {
      description: "Start, stop, restart a server, or cancel dependency wait.",
    },
  ),
  tool("alloco_unit_deploy", "change", ["runtime.deployUnit"], {
    description:
      "Deploy a server's latest Git commit or image tag, or build its Dockerfile again. Pass `source` to change it: another `kind` switches between a registry image, a Git repository and a Dockerfile sent as `dockerfileContent`. Pass `undo: true` to roll back one step. Failed builds change nothing.",
  }),
  tool("alloco_unit_runs", "read", ["runtime.listUnitRuns"], {
    description: "List a server's runs, newest first.",
    defaults: { limit: 20 },
  }),
  custom(
    "alloco_run_logs",
    "read",
    "Read the newest console lines of a run, or the latest run with logs.",
    {
      unitId: Ids.UnitId,
      runId: Schema.optionalKey(Ids.RunId),
      limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 500 }))),
    },
    function* ({ http, api }, { unitId, runId, limit = 200 }) {
      const latest =
        runId === undefined
          ? yield* call(RunLogQueries.latestRunLogs(api, unitId, limit))
          : undefined;
      const read = runId ?? latest?.runId;
      if (read === undefined || read === null) return { runId: null, lines: [] };
      const logs = yield* send(http, "runtime.readRunLogs", { unitId, runId: read, limit });
      return { runId: read, logs };
    },
  ),
  custom(
    "alloco_unit_metrics",
    "read",
    `Read CPU, memory, network and disk metrics since \`since\` (default 1h ago): newest ${POINTS} samples and per-minute rollups, oldest first.`,
    { unitId: Ids.UnitId, since: Schema.optionalKey(Schema.DateTimeUtcFromString) },
    function* ({ api }, { unitId, since }) {
      const now = yield* DateTime.now;
      const from = since ?? DateTime.subtract(now, { hours: 1 });
      const { metrics } = yield* call(
        api.runtime.getUnitMetrics({ params: { unitId }, query: { since: from } }),
      );
      return yield* Effect.orDie(
        encodeMetrics({
          ...metrics,
          samples: Arr.takeRight(metrics.samples, POINTS),
          rollups: Arr.takeRight(metrics.rollups, POINTS),
        }),
      );
    },
  ),
  tool("alloco_console_send", "change", ["console.sendConsoleCommand"], {
    description:
      "Send a command to a running server's console. Pass returned `seq` as `after` to alloco_console_output.",
  }),
  tool("alloco_console_output", "read", ["console.readConsoleOutput"], {
    description: "Read console lines after `after`, or before `before`, oldest first.",
  }),
  tool("alloco_unit_exec", "change", ["console.execInUnit"], {
    description:
      'Run a command in a running container as its user without a shell. Wrap in `["sh", "-c", "..."]` for pipes. Needs `console.exec`.',
    defaults: { timeoutMs: 30_000, maxOutputBytes: 65_536 },
  }),
  tool("alloco_access_log", "read", ["gateway.readAccessLog"], {
    description:
      "Read HTTP requests to a server's domains, newest first. Pass `next` as `cursor` for older ones.",
    defaults: { limit: 50 },
  }),

  tool("alloco_files_list", "read", ["files.listFiles"], {
    description:
      "List a directory in a server's volumes. Edit `managed` files with alloco_managed_files_edit.",
  }),
  custom(
    "alloco_files_read",
    "read",
    `Read a file up to ${MAX_FILE} bytes (utf8 or base64). Pass \`version\` to alloco_files_write.`,
    {
      unitId: Ids.UnitId,
      path: Files.FilePath,
      includeSecrets: Schema.optionalKey(Schema.Boolean),
    },
    function* ({ api }, { unitId, path, includeSecrets: allowed }) {
      const { headers, body } = yield* call(
        api.files.readFile({ params: { unitId }, query: { path } }),
      );
      if (headers[Files.FILE_SECRET_HEADER] === "rendered" && allowed !== true)
        return yield* holdsSecret;
      if (body.length > MAX_FILE) {
        return yield* refused(
          413,
          "File too large to read through a tool.",
          `${path} is ${body.length} bytes. Find text in it with alloco_files_search.`,
        );
      }
      const text = Option.liftThrowable(() => utf8.decode(body))();
      return {
        path,
        mode: headers[Files.FILE_MODE_HEADER],
        version: headers.etag,
        encoding: Option.isSome(text) ? "utf8" : "base64",
        content: Option.getOrElse(text, () => Base64.encode(body)),
      };
    },
  ),
  tool("alloco_files_search", "read", ["files.searchFile"], {
    description: "Find literal text in a file of any size.",
    extra: includeSecrets,
  }),
  custom(
    "alloco_files_write",
    "change",
    "Write a file in a server's volumes. Fails with `stale_revision` if changed since read. Use alloco_managed_files_edit for managed files.",
    {
      unitId: Ids.UnitId,
      path: Files.FilePath,
      version: Files.FileVersion.annotate({
        description: "Version from read, `*` to overwrite, or `new` to create only.",
      }),
      content: Schema.String,
      encoding: Encoding,
    },
    function* ({ api }, { unitId, path, version, content, encoding }) {
      const payload =
        encoding === "base64"
          ? yield* Effect.catch(Effect.fromResult(Base64.decode(content)), () =>
              refused(400, "Invalid base64 in `content`."),
            )
          : new TextEncoder().encode(content);
      const result = yield* call(
        api.files.writeFile({
          params: { unitId },
          payload,
          ...(version === "new"
            ? { query: { path, createOnly: true }, headers: {} }
            : { query: { path }, headers: { "if-match": version } }),
        }),
      );
      return { result };
    },
  ),
  edits(
    "alloco_files_edit",
    {
      mkdir: "files.makeDirectory",
      rename: "files.renameFile",
      delete: "files.deleteFile",
      extract: "files.extractArchive",
      compress: "files.compressArchive",
    },
    {
      description:
        "Edit volume files: `mkdir`, `rename`, `delete` (recursive), `extract` tar/zip, or `compress` files from one folder. `replace` allows overwriting.",
    },
  ),
  tool("alloco_managed_files_list", "read", ["storage.listManagedFiles"], {
    description: "List files written before every start, without content.",
    omit: ["content"],
  }),
  custom(
    "alloco_managed_file_get",
    "read",
    "Get a managed file's template without variable values.",
    { unitId: Ids.UnitId, fileId: Ids.ManagedFileId },
    function* ({ api }, { unitId, fileId }) {
      return yield* Effect.flatMap(
        call(api.storage.listManagedFiles({ params: { unitId } })),
        ({ files }) => {
          const file = files.find(({ id }) => id === fileId);
          return file === undefined
            ? refused(404, "Managed file not found")
            : Effect.orDie(encodeManagedFile(file));
        },
      );
    },
  ),
  edits(
    "alloco_managed_files_edit",
    {
      create: "storage.createManagedFile",
      update: "storage.updateManagedFile",
      delete: "storage.deleteManagedFile",
    },
    {
      description:
        "Create, update or delete a managed file (applies on next start). `{{NAME}}` expands variables and built-ins. Never put secrets in content; store them with alloco_variables_edit and reference them.",
      omit: ["content"],
    },
  ),

  tool(
    "alloco_variables_list",
    "read",
    ["catalog.listUnitVariables", "catalog.listProjectVariables"],
    {
      description: `List variables and revisions (secret values are null). ${VARIABLES}`,
    },
  ),
  tool(
    "alloco_variables_edit",
    "change",
    ["catalog.editUnitVariables", "catalog.editProjectVariables"],
    {
      description: `Set, generate or remove variables atomically (applies on next start). ${VARIABLES} Use \`generate\` for new secrets (never returned). For existing secrets, ask the user to run \`alloco variable set KEY --secret --value-file FILE\`.`,
    },
  ),
  edits(
    "alloco_ports_edit",
    { add: "catalog.addPort", update: "catalog.updatePort", remove: "catalog.removePort" },
    {
      description:
        "Add, publish or remove a port. `hostPort` publishes from the organisation's ranges on next start. Removing or unpublishing a port removes its domains.",
    },
  ),
  edits(
    "alloco_domains_edit",
    {
      claim: "gateway.claimDomain",
      update: "gateway.updateDomain",
      retry: "gateway.retryDomain",
      verify: "gateway.verifyDomain",
      release: "gateway.releaseDomain",
    },
    {
      description:
        "Claim, update, retry, verify or release a domain. Publish the verification TXT record then `retry`. `verify` skips proof and needs `node.settings`.",
    },
  ),
  tool("alloco_integrations_list", "read", ["gateway.listIntegrations"], {
    description: "List an organisation's integrations without credentials.",
  }),
  tool("alloco_volumes_list", "read", ["storage.listVolumes"], {
    description: "List a project's volumes, caps, backup policies and mounts.",
  }),
  edits(
    "alloco_volume_edit",
    {
      create: "storage.createVolume",
      cap: "storage.updateVolumeCap",
      "accept-files": "storage.previewVolumeFiles",
      delete: "storage.deleteVolume",
    },
    {
      description:
        "Create, resize or delete a volume and its data. `accept-files` only previews interrupted restore files; a person must run `alloco volume accept-files`.",
    },
  ),

  tool("alloco_operations_list", "read", ["operations.listOperations"], {
    description: "List operations, newest first. Pass `nextBefore` as `before` for older ones.",
    defaults: { limit: 20 },
  }),
  custom(
    "alloco_operation_get",
    "read",
    "Get an operation's steps, recovery choices and output.",
    { operationId: Ids.OperationId },
    function* (node, args) {
      return yield* together(
        node,
        ["operations.getOperation", "operations.readOperationLog"],
        args,
      );
    },
  ),
  tool("alloco_backups_list", "read", ["backups.listBackups"], {
    description: "List a project's backups, newest first. `export` and `uploaded` backups expire.",
  }),
  tool("alloco_backup_create", "create", ["backups.backUpVolume"], {
    description: "Back up a volume now. Writing servers may pause.",
  }),
  tool("alloco_backup_restore", "change", ["backups.restoreBackup"], {
    description:
      "Restore a backup into a volume. Stops mounting servers, takes a safety backup, and restarts them unless `keepStopped` is true.",
  }),
  tool("alloco_build_create", "create", ["builds.createBuild"], {
    description:
      "Build an image from a Git Dockerfile. Once `imageAvailable` is true, pass its ID as `process.buildId`. `argsFrom` copies earlier build args including secrets.",
  }),
  tool("alloco_builds_list", "read", ["builds.listBuilds"], {
    description:
      "List a project's builds, newest first. Pass `nextBefore` as `before` for older ones.",
    defaults: { limit: 20 },
  }),
  tool("alloco_build_get", "read", ["builds.getBuild"], {
    description: "Get a build's source, commit, state, error and image.",
  }),
  tool("alloco_build_log", "read", ["builds.readBuildLog"], {
    description: "Read a build log. Pass `next` as `after` with `epoch` until `done`.",
  }),
  tool("alloco_history_list", "read", ["history.listHistory"], {
    description:
      "List audit entries in a `scope`, newest first. Pass `nextBefore` as `before` for older ones.",
    defaults: { limit: 20 },
  }),
  tool("alloco_members_list", "read", ["access.listMemberships"], {
    description: "List role memberships on, above and within a scope.",
  }),
  tool("alloco_member_update", "change", ["access.updateMembership"], {
    description: "Change a membership's role or scope.",
  }),
  tool("alloco_roles_list", "read", ["access.listRoles", "access.listNodeRoles"], {
    description: `List roles with permissions, holders and revisions. ${HOME}`,
  }),
  tool("alloco_role_create", "create", ["access.createRole"], {
    description: "Create an organisation role.",
  }),
  tool("alloco_capabilities_check", "read", ["access.check"], {
    description:
      "Check permissions for actions without running them. Denials include `missing` rights and `extendUrl` if the owner can grant them.",
  }),
  custom(
    "alloco_token_extend_url",
    "read",
    "Build a link for the token owner to approve extra permissions. Grants nothing until confirmed.",
    {
      add: Schema.Array(Schema.String)
        .check(Schema.isMinLength(1))
        .annotate({
          description: `Up to ${TokenExtension.MAX_ADDITIONS} grants as \`<permission>[:<id>]\` (\`org_\`, \`prj_\`, \`unt_\`, or omitted for node).`,
        }),
      reason: Schema.optionalKey(Schema.String).annotate({
        description: "One-line note shown to the owner.",
      }),
      tokenId: Schema.optionalKey(Ids.TokenId).annotate({
        description: "Defaults to the calling token.",
      }),
    },
    function* (node, { add, reason = null, tokenId }) {
      const additions = yield* Effect.forEach(add, additionOf, { concurrency: 1 });
      const extension = { tokenId: yield* tokenOf(node, tokenId), add: additions, reason };
      const origin = yield* node.origin;
      const url = TokenExtension.build(extension, origin);
      return url === undefined
        ? yield* refused(
            400,
            `Ask for at most ${TokenExtension.MAX_ADDITIONS} permissions at once.`,
          )
        : { url };
    },
  ),

  tool("alloco_node_status", "read", ["health.nodeStatus"], {
    description: "Check node health summary and approximate free CPU, memory and disk.",
  }),
  tool("alloco_node_health", "read", ["catalog.getNodeHealth"], {
    description: "Get all node health checks, findings and fixes. Needs `node.read`.",
  }),
  tool("alloco_alerts_list", "read", ["alerts.listAlerts"], {
    description: "List alerts, newest first (defaults to open).",
    defaults: { state: "open", limit: 20 },
  }),
  tool("alloco_system_settings_get", "read", ["system.getNodeSettings"], {
    description:
      "Get node settings. `pendingRestart` lists changes waiting for `alloco system restart`.",
  }),
];

export const tools = Toolkit.make(...Arr.map(definitions, (one) => one.tool));

export const handlers = (node: Node) =>
  tools.toLayer(Record.fromIterableWith(definitions, (one) => [one.tool.name, one.handle(node)]));
