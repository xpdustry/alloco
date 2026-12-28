import {
  Alerts,
  Backups,
  Catalog,
  Gateway,
  Ids,
  NodeStatusSnapshot,
  System,
} from "@alloco/contract";
import { Toolkit } from "effect/ai";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  ALERT_PAGE,
  AT_MOST_ONE_PLACE,
  CHANGES,
  PlaceParams,
  READS,
  type V1,
  WAITS,
  awaitable,
  awaited,
  bare,
  call,
  change,
  changed,
  limitUpTo,
  needsNode,
  placeOf,
  started,
  tool,
  writes,
} from "./ToolHelpers.ts";

const SystemBackupsOverview = Schema.Struct({
  local: System.SystemBackupList.fields.backups,
  offsite: System.OffsiteBackups,
  masterKey: System.MasterKeyStatus,
});

export const definitions = [
  bare("alloco_node_status", READS, {
    description:
      "Check `engineUp`, `gatewayUp`, `degraded` and available `headroom` at `observedAt`. CPU (millicores), memory and disk (MiB) are lower bounds or null if unknown. Organisation budgets may be lower. Any member can read this summary. For detailed findings use alloco_node_health (`node.read`).",
    success: NodeStatusSnapshot,
  }),
  bare("alloco_node_health", READS, {
    description: `Get the full node health report: each check's status, findings, and fixes. A check can include the IDs of its volumes and organisations, and sizes in bytes. ${needsNode("node.read")} A caller refused it can still read alloco_node_status.`,
    success: Catalog.NodeHealthSnapshot,
  }),
  bare("alloco_system_builds_get", READS, {
    description: `Get node-wide Git build resource limits (CPU, memory, disk, timeout) and current \`revision\`. ${needsNode("node.read")}`,
    success: System.RevisedBuildSettings,
  }),
  tool("alloco_system_builds_set", CHANGES, {
    description: `Replace node-wide Git build resource limits. Send all fields with the \`revision\` from alloco_system_builds_get. ${needsNode("node.recipes")}`,
    parameters: Schema.Struct(System.RevisedBuildSettings.fields),
    success: changed(System.RevisedBuildSettings),
  }),
  tool("alloco_system_builds_clear_cache", CHANGES, {
    description: `Empty every project's build cache to free disk space. It starts once no build runs, and new builds wait for it. The next build of each project is slower. Servers and their images are not affected. Returns \`operationId\`. ${WAITS} ${needsNode("node.recipes")}`,
    parameters: awaitable({}),
    success: started(Backups.OperationAccepted),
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
  tool("alloco_notifications_get", READS, {
    description:
      "Get open node and account notifications. Pass orgId to include that organisation's alerts and operations needing attention. The unseen count includes unacknowledged alerts and stuck operations beyond the returned rows.",
    parameters: Schema.Struct({ orgId: Schema.optionalKey(Ids.OrgId) }),
    success: Alerts.Notifications,
  }),
  tool("alloco_alerts_list", READS, {
    description: `List visible alerts, newest first. These include dependency timeouts (\`dependency_ready_timeout\`), servers that are not ready after their timeout (\`ready_timeout\`), halted crash loops (\`crash_loop_halted\`) failed backups or certificates, and volumes close to their limit (\`volume_near_full\`). An API token warns its owner before it expires (\`token_expiring\`) and once it has (\`token_expired\`), filed on \`person:<id>\`: a token sees only those about itself. ${AT_MOST_ONE_PLACE}. \`state\` defaults to \`open\`. Check \`occurrences\` for repeats and \`acknowledgedAt\` to see if someone acknowledged the alert. Use alloco_alert_update to acknowledge or resolve it. Pass \`nextBefore\` as \`before\` for older alerts (default ${ALERT_PAGE.default}, max ${ALERT_PAGE.max}).`,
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
    description: `Get node configuration and current \`revision\`. \`logLevel\`, \`keepSystemBackups\`, \`systemBackupS3\` (the bucket off-site \`alloco.db\` copies go to), and \`nodeName\` (\`null\` defaults to \`hostName\`) apply live. \`otlpEndpoint\`, \`otlpHeaders\` (write-only; indicated by \`hasOtlpHeaders\`), \`gatewayCpuMillis\`, and \`gatewayMemoryMib\` require a restart (\`pendingRestart\` lists unapplied changes and \`restart\` reports whether alloco_system_restart is supported). ${needsNode("node.settings")}`,
    success: System.NodeSettings,
  }),
  tool("alloco_system_settings_set", CHANGES, {
    description: `Update node settings. Send \`revision\` from alloco_system_settings_get and only the fields to change. \`otlpHeaders\` takes comma-separated \`Key=Value\` pairs (encrypted, never returned; omit to keep, \`null\` to clear). \`systemBackupS3\` replaces the whole off-site destination; omit its \`secretAccessKey\` to keep the stored one, then check it with alloco_system_backups_test. Restart-only changes appear in \`pendingRestart\` until alloco_system_restart runs. ${needsNode("node.settings")}`,
    parameters: Schema.Struct(System.NodeSettingsUpdate.fields),
    success: changed(System.NodeSettings),
  }),
  bare("alloco_system_backups_get", READS, {
    description: `Get the \`alloco.db\` backups on the node (\`local\`), the state of the off-site copies (\`offsite\`: \`destination\` is null when not configured, \`problem\` says why the last upload failed), and whether an admin saved the master key (\`masterKey.masterKeyBackedUpAt\`). No tool returns the key itself: ask a node admin to save it in the panel or with \`alloco system master-key export\`. Configure the bucket with \`systemBackupS3\` in alloco_system_settings_set. ${needsNode("node.read")}`,
    success: SystemBackupsOverview,
  }),
  bare("alloco_system_backups_test", CHANGES, {
    description: `Check the off-site backup bucket by writing, reading, listing and deleting a small object. \`ok\` is false when any of it fails, with the reason in \`detail\`. Success also uploads missing copies soon after. ${needsNode("node.settings")}`,
    success: System.OffsiteTest,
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

const toolkit = Toolkit.make(...definitions);

const REPORT_HINT =
  "alloco_node_status still says whether the engine and gateway are up and how much room the node has.";

export const handlers = (api: V1) =>
  toolkit.of({
    alloco_node_status: () => call(api.health.nodeStatus()),
    alloco_node_health: () =>
      call(api.catalog.getNodeHealth()).pipe(
        Effect.mapError((failure) =>
          failure.status === 403 ? { ...failure, hint: `${failure.hint} ${REPORT_HINT}` } : failure,
        ),
      ),
    alloco_system_builds_get: () => call(api.system.getBuildSettings()),
    alloco_system_builds_set: (payload) => change(api.system.updateBuildSettings({ payload })),
    alloco_system_builds_clear_cache: ({ waitMs }) =>
      awaited(api, waitMs, api.system.clearBuildCache()),
    alloco_system_domains_get: () => call(api.gateway.getDomainSettings()),
    alloco_system_domains_set: (payload) => change(api.gateway.updateDomainSettings({ payload })),
    alloco_notifications_get: (query) => call(api.alerts.getNotifications({ query })),
    alloco_alerts_list: ({ state, limit, orgId, projectId, unitId, node, ...query }) =>
      Effect.flatMap(placeOf({ orgId, projectId, unitId, node }, false), (place) =>
        call(
          api.alerts.listAlerts({
            query: {
              ...query,
              ...place,
              ...(state === "all" ? {} : { state: state ?? "open" }),
              limit: limit ?? ALERT_PAGE.default,
            },
          }),
        ),
      ),
    alloco_alert_update: ({ alertId, action }) =>
      change(
        action === "acknowledge"
          ? api.alerts.acknowledgeAlert({ params: { alertId } })
          : api.alerts.resolveAlert({ params: { alertId } }),
      ),
    alloco_system_settings_get: () => call(api.system.getNodeSettings()),
    alloco_system_settings_set: (payload) =>
      Effect.map(change(api.system.updateNodeSettings({ payload })), (answer) =>
        answer.result.pendingRestart.length === 0
          ? answer
          : {
              ...answer,
              next: answer.result.restart.supported
                ? `Saved. ${answer.result.pendingRestart.join(", ")} apply on restart: call alloco_system_restart when a short outage is fine.`
                : `Saved. ${answer.result.pendingRestart.join(", ")} apply once the node container restarts on the host: ${answer.result.restart.unsupportedReason ?? ""}`.trim(),
            },
      ),
    alloco_system_backups_get: () =>
      call(
        Effect.all(
          {
            local: Effect.map(api.system.listSystemBackups(), ({ backups }) => backups),
            offsite: api.system.getOffsiteBackups(),
            masterKey: api.system.getMasterKey(),
          },
          { concurrency: 3 },
        ),
      ),
    alloco_system_backups_test: () => call(api.system.testOffsiteBackups()),
    alloco_system_restart: () =>
      Effect.map(change(api.system.restartSystem()), (answer) => ({
        ...answer,
        next: "The node is restarting and will not answer for up to a minute. Then call alloco_system_settings_get: an empty pendingRestart means the settings apply. If it rolled back, the node runs as before and pendingRestart still lists them.",
      })),
    alloco_system_starts_get: () => call(api.system.getStartSettings()),
    alloco_system_starts_set: (payload) => change(api.system.updateStartSettings({ payload })),
  });
