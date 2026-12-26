import {
  Backups,
  Catalog,
  Gateway,
  Ids,
  Printable,
  type RecipeFormat,
  Runtime,
  Sources,
} from "@alloco/contract";
import { Tool, Toolkit } from "effect/ai";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import {
  CHANGES,
  CHECK_BOUNDS,
  CREATES,
  DomainId,
  OrgId,
  PortId,
  ProjectId,
  READS,
  REMOVES,
  type Refused,
  type Scope,
  type Sent,
  UnitId,
  UnitParams,
  type V1,
  VolumeId,
  WAITS,
  awaitable,
  awaited,
  call,
  change,
  changed,
  emptied,
  needsNode,
  op,
  refused,
  started,
  tool,
  deadlineOf,
  restartParams,
  restartedAfter,
  restarting,
  savedThenRestarted,
} from "./ToolHelpers.ts";

const RecipePhase = Schema.Literals([
  "install",
  "update",
  "reinstall",
] satisfies ReadonlyArray<RecipeFormat.Phase>);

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
    "`set` replaces the organisation's `approvedDomains` (up to 64) using the `revision` you read; removing a domain does not unverify existing claims. `revoke_zone` revokes a proven zone so future claims require proof again.",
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
  op("accept-files", { volumeId: VolumeId }),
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
    "`create` a volume in a project, capped in bytes against its disk budget; `cap` changes the cap (send the volume's `revision`; refused below what it holds); `accept_directory` uses the directory with this `identity` as the volume from now on. It does not say that its files are complete. Read it with alloco_volume_directory, show the user what is in it, and accept it only when they say so; `delete` an unmounted volume and its data.",
});

export const definitions = [
  tool("alloco_unit_create", CREATES, {
    description: `Create a server in a project. For a recipe, pass \`orgId\` to alloco_recipes_list, then supply \`recipeRevisionId\`, the recipe's \`kind\` (default \`game\`) and any required \`values\`. Otherwise use \`kind: app\` with \`process.image\` or a successful build's \`process.buildId\` from this project. You can set limits, mounts (including new volumes), ports, variables and \`startsAfter\`. Returns the unit and an \`operationId\` for setup, or null if none. \`start: true\` requests a start after setup. If setup fails, check the operation and call alloco_unit_get. Early failures can undo creation. If the server remains, check \`unit.setup.error\`. Retry with alloco_unit_recipe (phase \`install\`) for a recipe or alloco_unit_power (action \`start\`) otherwise. ${READINESS} ${WAITS}`,
    parameters: awaitable({ projectId: ProjectId, ...Catalog.UnitCreate.fields }),
    success: started(Catalog.UnitChange),
  }),
  tool("alloco_unit_edit", CHANGES, {
    description: `Edit a server using its \`revision\` from alloco_unit_get. A stale revision returns \`stale_revision\` without changes. Set the name, limits, \`startsAfter\` or complete mount list. In \`process\`, omitted fields keep their values, lists replace whole lists and \`null\` resets a field. To switch recipe revisions, send \`recipeRevisionId\` and any required \`values\` together. They replace the server's own values for those keys. Besides \`settings.write\`, changing limits needs \`servers.resize\` and switching revisions needs \`power.update\`. alloco tries to apply limits immediately. Check \`config.pendingRestart\` for changes that need a restart, including process, recipe and mount changes, or pass \`restart: true\` to restart once saved. ${READINESS} ${WAITS}`,
    parameters: awaitable({
      ...UnitParams,
      ...Catalog.UnitUpdate.fields,
      ...restartParams(
        "the server if it waits for a restart for any reason (`config.pendingRestart`)",
      ),
    }),
    success: restarting(started(Catalog.UnitChange)),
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
      phase: RecipePhase,
    }),
    success: started(Backups.OperationAccepted),
  }),
  tool("alloco_unit_source", READS, {
    description:
      "Read where a server's image comes from (registry image, Git repository or recipe), the image and commit it runs, the image an undo goes back to, and its latest deploy with the state, `buildId` and error. `running` is the image it still runs when it waits for a restart. Read a build's output with alloco_build_log.",
    parameters: Schema.Struct(UnitParams),
    success: Schema.Struct({ source: Sources.UnitSourceView }),
  }),
  tool("alloco_unit_deploy", CHANGES, {
    description: `Deploy an existing server from its source. Without \`source\` or \`undo\`, build the latest commit of its Git ref, or check its image tag. The server keeps running during the build, then only its image changes and it restarts if it should be running. A failed build changes nothing. Pass \`undo: true\` to go back one step. Pass \`source\` to change the image, or any part of the Git source. What is left out stays as it is. Needs \`power.update\`. Changing \`source\` also needs \`settings.write\` and \`servers.custom\`. A newer deploy replaces one that waits for the build slot. If the image tag did not move, nothing restarts and \`upToDate\` in alloco_unit_source is true. Stop a deploy with alloco_operation_cancel. ${WAITS}`,
    parameters: awaitable({ ...UnitParams, ...Sources.DeployRequest.fields }),
    success: started(Sources.DeployResult),
  }),
  tool("alloco_variables_list", READS, {
    description: `List environment variables with their \`revision\`. ${SCOPE} Secret values are always null.`,
    parameters: Schema.Struct(VariableScope),
    success: Schema.Struct({ variables: SafeVariables }),
  }),
  tool("alloco_variables_edit", CHANGES, {
    description: `Set, generate or remove environment variables, all or nothing. ${SCOPE} For a new secret, use \`op: "generate"\`: the node makes up the value and never returns it, so you do not handle it. To store a secret that already exists, have it set from a file or environment variable with \`alloco variable set KEY --secret --value-file FILE\` (or \`--value-env NAME\`), and do not put its value in \`set\`. \`generate\` with \`revision: null\` only creates. With the revision of an existing variable it replaces the value for good, so do that only when asked to. Each edit names the \`revision\` it read (null to create); if any changed since, returns \`stale_revision\` without changes. Units see changes on their next start, or at once with \`restart: true\`. Returns the variables, secret values null. Needs \`settings.write\` where they are set for plain variables, \`secrets.manage\` for secrets, and both to turn one into the other.`,
    parameters: awaitable({
      ...VariableScope,
      ...Catalog.VariableEdits.fields,
      ...restartParams(
        "each server the variables apply to (the unit, or every unit of the project) that waits for a restart for its variables",
      ),
    }),
    success: restarting(changed(SafeVariables)),
  }),
  tool("alloco_ports_edit", CHANGES, {
    description: `Add, publish or remove one of a unit's ports per call. A running unit publishes a new port on its next start, or at once with \`restart: true\`; moving a published one is refused (\`port_live\`) until it stops. Returns the port (null on remove).`,
    parameters: awaitable({
      ...UnitParams,
      edit: PortsEdit,
      ...restartParams("the server if it waits for a restart for its ports"),
    }),
    success: restarting(changed(Schema.NullOr(Catalog.UnitPort))),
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
  tool("alloco_volume_directory", READS, {
    description:
      "Show what is in a volume's directory on the node, and whether alloco knows it as the volume. `refused` usually means that its disk is not mounted. Show the person the result and the command. Only they may accept it. Needs `node.read`.",
    parameters: Schema.Struct({ volumeId: VolumeId }),
    success: Schema.Struct({
      result: Runtime.VolumeDirectory,
      next: Schema.optionalKey(Schema.String),
    }),
  }),
  tool("alloco_volume_edit", CHANGES, {
    description: `Create, re-cap or delete one volume per call. Accept-files only previews an interrupted restore. Show the person the result and the command. Only they may accept. Mount a new volume with alloco_unit_create or alloco_unit_edit. Returns the volume (null on delete).`,
    parameters: Schema.Struct({ edit: VolumeEdit }),
    success: changed(Schema.NullOr(Runtime.Volume)),
  }),
] as const;

const toolkit = Toolkit.make(...definitions);
type Params<N extends keyof typeof toolkit.tools> = Tool.Parameters<(typeof toolkit.tools)[N]>;

/**
 * What DNS or a provider said, short enough for a tool result and with nothing in it that would
 * steer the terminal a client shows the result on.
 */
const clipped = (heard: string) => {
  const text = Printable.escape(heard);
  return text.length <= CHECK_BOUNDS.chars ? text : `${text.slice(0, CHECK_BOUNDS.chars)}…`;
};

const clippedOrNull = (heard: string | null) => (heard === null ? null : clipped(heard));

const boundedCheck = (check: Gateway.DomainCheck): Gateway.DomainCheck => ({
  ...check,
  expected: Arr.map(Arr.take(check.expected, CHECK_BOUNDS.records), clipped),
  found: Arr.map(Arr.take(check.found, CHECK_BOUNDS.records), (record) => ({
    ...record,
    value: clipped(record.value),
  })),
  omitted: check.omitted + Math.max(0, check.found.length - CHECK_BOUNDS.records),
  resolver:
    check.resolver === null
      ? null
      : {
          ...check.resolver,
          name: clippedOrNull(check.resolver.name),
          reason: clippedOrNull(check.resolver.reason),
        },
  error: clippedOrNull(check.error),
});

/** A domain whose DNS check holds few enough records, and short enough, for one tool result. */
export const boundedDomain = (domain: Gateway.Domain): Gateway.Domain =>
  domain.kind === "direct" || domain.lastCheck === null
    ? domain
    : {
        ...domain,
        lastCheck: {
          ...domain.lastCheck,
          summary: Printable.escape(domain.lastCheck.summary),
          checks: Arr.map(domain.lastCheck.checks, boundedCheck),
          warnings: Arr.map(domain.lastCheck.warnings, (warning) => ({
            ...warning,
            detail: Printable.escape(warning.detail),
          })),
        },
      };

/** What an HTTP domain that is not verified yet waits for, and what to do about it. */
const unverifiedAdvice = (domain: Gateway.Domain | null) => {
  if (domain === null || domain.kind === "direct" || domain.verification.verifiedAt !== null) {
    return undefined;
  }
  const { name, value, zoneRecord } = domain.verification;
  const zone =
    zoneRecord === null
      ? ""
      : `, or TXT ${zoneRecord.name} = ${zoneRecord.value} to prove its whole zone`;
  return `${domain.hostname} is not verified: ${domain.lastCheck?.summary ?? "no DNS check yet."} Publish TXT ${name} = ${value}${zone}, then retry; someone holding \`node.settings\` can also verify it.`;
};

/** Secrets never leave through a tool, whatever the node answers. */
const withoutSecrets = (variables: ReadonlyArray<Catalog.Variable>) =>
  Arr.map(variables, (variable) =>
    variable.kind === "secret" ? { ...variable, value: null } : variable,
  );

const scopeOf = ({
  projectId,
  unitId,
}: Params<"alloco_variables_list">): Effect.Effect<Scope, Refused> => {
  if (projectId !== undefined && unitId === undefined) return Effect.succeed({ projectId });
  if (unitId !== undefined && projectId === undefined) return Effect.succeed({ unitId });
  return Effect.fail(refused(400, "Pass exactly one of `projectId` or `unitId`.", {}));
};

const listVariables = (api: V1, params: Scope) =>
  "projectId" in params
    ? api.catalog.listProjectVariables({ params })
    : api.catalog.listUnitVariables({ params });

const editVariables = (api: V1, params: Scope, payload: Catalog.VariableEdits) =>
  Effect.map(
    "projectId" in params
      ? api.catalog.editProjectVariables({ params, payload })
      : api.catalog.editUnitVariables({ params, payload }),
    withoutSecrets,
  );

const portsEdit = (
  api: V1,
  unitId: Ids.UnitId,
  edit: Params<"alloco_ports_edit">["edit"],
): Sent<Catalog.UnitPort | null, V1["catalog"]["addPort"]> => {
  switch (edit.op) {
    case "add":
      return api.catalog.addPort({
        params: { unitId },
        payload: Struct.omit(edit, ["op"]),
      });
    case "update":
      return api.catalog.updatePort({
        params: { unitId, portId: edit.portId },
        payload: Struct.omit(edit, ["op", "portId"]),
      });
    case "remove":
      return emptied(api.catalog.removePort({ params: { unitId, portId: edit.portId } }));
  }
};

const domainsEdit = (
  api: V1,
  unitId: Ids.UnitId,
  edit: Params<"alloco_domains_edit">["edit"],
): Sent<Gateway.Domain | null, V1["gateway"]["claimDomain"]> => {
  switch (edit.op) {
    case "claim":
      return api.gateway.claimDomain({
        params: { unitId },
        payload: Struct.omit(edit, ["op"]),
      });
    case "update":
      return api.gateway.updateDomain({
        params: { unitId, domainId: edit.domainId },
        payload: Struct.omit(edit, ["op", "domainId"]),
      });
    case "retry":
      return api.gateway.retryDomain({ params: { unitId, domainId: edit.domainId } });
    case "verify":
      return api.gateway.verifyDomain({ params: { unitId, domainId: edit.domainId } });
    case "release":
      return emptied(api.gateway.releaseDomain({ params: { unitId, domainId: edit.domainId } }));
  }
};

/** {@link change} of a domain: its answer bounded, and `next` saying what it still waits for. */
const domainChange = (request: ReturnType<typeof domainsEdit>) =>
  Effect.map(change(request), ({ result: answered }) => {
    const result = answered === null ? null : boundedDomain(answered);
    const next = unverifiedAdvice(result);
    return { result, ...(next === undefined ? {} : { next }) };
  });

const domainVerificationEdit = (
  api: V1,
  orgId: Ids.OrgId,
  edit: Params<"alloco_domain_verification_edit">["edit"],
): Sent<Gateway.OrgDomainVerification | null, V1["gateway"]["setOrgDomainVerification"]> => {
  switch (edit.op) {
    case "set":
      return api.gateway.setOrgDomainVerification({
        params: { orgId },
        payload: Struct.omit(edit, ["op"]),
      });
    case "revoke_zone":
      return emptied(api.gateway.revokeProvenZone({ params: { orgId, zone: edit.zone } }));
  }
};

const integrationsEdit = (
  api: V1,
  orgId: Ids.OrgId,
  edit: Params<"alloco_integrations_edit">["edit"],
): Sent<Gateway.Integration | null, V1["gateway"]["updateIntegration"]> => {
  switch (edit.op) {
    case "create":
      return api.gateway.createIntegration({
        params: { orgId },
        payload: Struct.omit(edit, ["op"]),
      });
    case "update":
      return api.gateway.updateIntegration({
        params: { orgId, integrationId: edit.integrationId },
        payload: Struct.omit(edit, ["op", "integrationId"]),
      });
    case "test":
      return api.gateway.testIntegration({
        params: { orgId, integrationId: edit.integrationId },
      });
    case "delete":
      return emptied(
        api.gateway.deleteIntegration({
          params: { orgId, integrationId: edit.integrationId },
        }),
      );
  }
};

const volumeEdit = (
  api: V1,
  edit: Params<"alloco_volume_edit">["edit"],
): Sent<Runtime.Volume | null, V1["storage"]["deleteVolume"]> => {
  switch (edit.op) {
    case "create":
      return api.storage.createVolume({
        params: { projectId: edit.projectId },
        payload: Struct.omit(edit, ["op", "projectId"]),
      });
    case "accept-files":
      return Effect.map(
        api.storage.previewVolumeFiles({ params: { volumeId: edit.volumeId } }),
        (v) => v.volume,
      );
    case "cap":
      return api.storage.updateVolumeCap({
        params: { volumeId: edit.volumeId },
        payload: Struct.omit(edit, ["op", "volumeId"]),
      });
    case "delete":
      return emptied(
        api.storage.deleteVolume({
          params: { volumeId: edit.volumeId },
          query: edit.deleteBackups === undefined ? {} : { deleteBackups: edit.deleteBackups },
        }),
      );
  }
};

const recipeOf = (api: V1, phase: RecipeFormat.Phase) => {
  const endpoints = {
    install: api.runtime.runInstall,
    update: api.runtime.runUpdate,
    reinstall: api.runtime.runReinstall,
  } satisfies Readonly<Record<RecipeFormat.Phase, unknown>>;
  return endpoints[phase];
};

/** A unit change answers with the server as it was; after the wait, as it is. */
const unitAfter = (api: V1) => (answered: Catalog.UnitChange) =>
  Effect.map(api.catalog.getUnit({ params: { unitId: answered.unit.id } }), ({ unit }) => ({
    ...answered,
    unit,
  }));

export const handlers = (api: V1) =>
  toolkit.of({
    alloco_unit_create: ({ projectId, waitMs, ...payload }) =>
      awaited(api, waitMs, api.catalog.createUnit({ params: { projectId }, payload }), {
        reread: unitAfter(api),
      }),
    alloco_unit_edit: ({ unitId, waitMs, restart, ...payload }) => {
      const edited = awaited(api, waitMs, api.catalog.updateUnit({ params: { unitId }, payload }), {
        reread: unitAfter(api),
      });
      return restart === true
        ? Effect.flatMap(deadlineOf(waitMs), (until) =>
            Effect.flatMap(edited, restartedAfter(api, { unitId }, undefined, until)),
          )
        : edited;
    },
    alloco_unit_delete: ({ unitId, waitMs }) =>
      awaited(api, waitMs, api.catalog.deleteUnit({ params: { unitId } })),
    alloco_unit_recipe: ({ unitId, phase, waitMs }) =>
      awaited(api, waitMs, recipeOf(api, phase)({ params: { unitId } })),
    alloco_unit_source: ({ unitId }) =>
      call(
        Effect.map(api.runtime.getUnitSource({ params: { unitId } }), ({ source }) => ({ source })),
      ),
    alloco_unit_deploy: ({ unitId, waitMs, ...payload }) =>
      awaited(api, waitMs, api.runtime.deployUnit({ params: { unitId }, payload })),
    alloco_variables_list: (scope) =>
      Effect.flatMap(scopeOf(scope), (resolved) =>
        call(
          Effect.map(listVariables(api, resolved), (list) => ({
            variables: withoutSecrets(list.variables),
          })),
        ),
      ),
    alloco_variables_edit: ({ edits, restart, waitMs, ...scope }) =>
      Effect.flatMap(scopeOf(scope), (resolved) =>
        savedThenRestarted(
          api,
          resolved,
          "variables",
          { restart, waitMs },
          change(editVariables(api, resolved, { edits })),
        ),
      ),
    alloco_ports_edit: ({ unitId, edit, restart, waitMs }) =>
      savedThenRestarted(
        api,
        { unitId },
        "ports",
        { restart, waitMs },
        change(portsEdit(api, unitId, edit)),
      ),
    alloco_domains_edit: ({ unitId, edit }) => domainChange(domainsEdit(api, unitId, edit)),
    alloco_domain_verification_get: ({ orgId }) =>
      call(api.gateway.getOrgDomainVerification({ params: { orgId } })),
    alloco_domain_verification_edit: ({ orgId, edit }) =>
      change(domainVerificationEdit(api, orgId, edit)),
    alloco_integrations_list: ({ orgId }) =>
      call(
        Effect.map(api.gateway.listIntegrations({ params: { orgId } }), (list) => ({
          integrations: list.integrations,
        })),
      ),
    alloco_integrations_edit: ({ orgId, edit }) => change(integrationsEdit(api, orgId, edit)),
    alloco_volumes_list: ({ projectId }) =>
      call(
        Effect.map(api.storage.listVolumes({ params: { projectId } }), (list) => ({
          volumes: list.volumes,
        })),
      ),
    alloco_volume_directory: ({ volumeId }) =>
      Effect.map(call(api.storage.getVolumeDirectory({ params: { volumeId } })), (result) =>
        result.state === "accepted"
          ? { result }
          : {
              result,
              next: `Mount the volume's disk. If the person moved its files, or it is empty on purpose, only they may accept it with ${Runtime.acceptDirectoryCommand(volumeId)}.`,
            },
      ),
    alloco_volume_edit: ({ edit }) =>
      Effect.map(change(volumeEdit(api, edit)), ({ result }) =>
        edit.op === "accept-files" && result?.incomplete !== undefined
          ? {
              result,
              next: `Show the preview to the person. Only they may confirm with ${Runtime.acceptFilesCommand(result)}.`,
            }
          : { result },
      ),
  });
