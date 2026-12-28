import { Bytes, Catalog, Liveness, NodeStatusSnapshot, Readiness } from "@alloco/contract";
import * as Arr from "effect/Array";
import { Command } from "effect/cli";
import * as Effect from "effect/Effect";

import * as Calls from "./ApiCalls.ts";
import * as Render from "./CliRender.ts";
import * as Res from "./CliResource.ts";

const showLiveness = Render.answer(Liveness, (health) => [
  `alloco ${health.version}: ${health.status}`,
]);

const volumeRow = (volume: Catalog.HealthVolume, said: string | undefined) => [
  `  ${volume.name}`,
  volume.id,
  Arr.join(
    Arr.map(volume.servers, ({ id, name }) => `${name} (${id})`),
    ", ",
  ) || "-",
  Render.orDash(said),
];

const linesOf = (step: Catalog.HealthStep): ReadonlyArray<string> => {
  if ("command" in step) return [`    $ ${step.command}`];
  if ("heading" in step) return [`    ${step.heading}:`];
  if ("path" in step) return [`    - ${step.name}: ${step.path}`];
  return Arr.map("choices" in step ? step.choices : [step.text], (text) => `    - ${text}`);
};

const detailsOf = (check: Catalog.NodeHealthCheck): ReadonlyArray<string> => {
  const { volumes = [], organisations = [], storage } = check;
  const rows = [
    ...Arr.map(volumes, (volume) => volumeRow(volume, volume.note)),
    ...Arr.map(storage?.largestVolumes ?? [], ({ volume, bytes }) =>
      volumeRow(volume, Bytes.format(bytes)),
    ),
    ...Arr.map(organisations, ({ id, name }) => [`  ${name}`, id, "", ""]),
  ];
  const sizes = Arr.flatMap(Object.entries(storage ?? {}), ([key, bytes]) =>
    typeof bytes === "number" ? [[`  ${key}`, Bytes.format(bytes)] as const] : [],
  );
  return check.status === "pass" && rows.length + sizes.length === 0
    ? []
    : [
        "",
        `${check.id}: ${check.title}`,
        `  found: ${check.found}`,
        ...(check.fix === null ? [] : ["  fix:", ...Arr.flatMap(check.fix, linesOf)]),
        ...Render.fields(sizes),
        ...(rows.length === 0 ? [] : Render.table(["  NAME", "ID", "SERVERS", "NOTE"], rows)),
      ];
};

const showNodeHealth = Render.tableAnswer(
  Catalog.NodeHealthSnapshot,
  ["CHECK", "STATUS", "TITLE", "RAN"],
  ({ report }) => report.checks,
  (check) => [check.id, check.status, check.title, Render.when(check.ranAt)],
  { footer: ({ report }) => Arr.flatMap(report.checks, detailsOf) },
);

const REPORT_HINTS: Calls.Hints = {
  403: "`alloco health status` shows what any member can read (engine, gateway, headroom)",
};

const healthNode = Res.readCmd(
  "node",
  "Show the full node health report with its fixes (node.read; others get health status instead)",
  {},
  (api) => api.catalog.getNodeHealth(),
  showNodeHealth,
  REPORT_HINTS,
);

const healthRecheck = Res.readCmd(
  "recheck",
  "Re-run all node health checks now (node.settings)",
  {},
  (api) => Effect.andThen(api.runtime.recheckNodeHealth(), api.catalog.getNodeHealth()),
  showNodeHealth,
  REPORT_HINTS,
);

const showReady = Render.answer(Readiness, (ready: Readiness) => [
  `alloco ${ready.version}: ${ready.status}`,
  ...Render.table(
    ["CHECK", "READY", "DETAIL"],
    Arr.map(ready.checks, (check) => [check.name, check.ready ? "yes" : "no", check.detail]),
  ),
]);

const healthReady = Res.readCmd(
  "ready",
  "Check full node readiness: store, engine, and gateway",
  {},
  (api) => api.health.ready(),
  showReady,
);

const headroom = (amount: number | null, unit: string) =>
  amount === null ? "unknown" : `at least ${amount} ${unit}`;

const showNodeStatus = Render.fieldsAnswer(NodeStatusSnapshot, ({ status }) => [
  ["node", status.degraded ? "degraded" : "healthy"],
  ["engine", status.engineUp ? "up" : "down"],
  ["gateway", status.gatewayUp ? "up" : "down"],
  ["cpu left", headroom(status.headroom.cpuMillis, "millicores")],
  ["memory left", headroom(status.headroom.memoryMiB, "MiB")],
  ["disk left", headroom(status.headroom.diskMiB, "MiB")],
  ["checked", status.checkedAt === null ? "never" : Render.when(status.checkedAt)],
  ["observed", Render.when(status.observedAt)],
]);

const healthStatus = Res.readCmd(
  "status",
  "Show whether the node is up and about how much room it has: engine, gateway, and CPU, memory and disk left in doubling steps (any member, or token holding a role; no findings)",
  {},
  (api) => api.health.nodeStatus(),
  showNodeStatus,
);

export const health = Command.make("health", {}, () =>
  Calls.read((api) => api.health.live(), showLiveness),
).pipe(
  Command.withDescription("Check node liveness, status and health checks"),
  Command.withSubcommands([healthReady, healthStatus, healthNode, healthRecheck]),
);
