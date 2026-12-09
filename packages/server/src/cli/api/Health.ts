import { Catalog, Healthz, NodeStatusSnapshot, Readiness } from "@alloco/contract";
import * as Arr from "effect/Array";
import { Command } from "effect/cli";
import * as Effect from "effect/Effect";

import * as Calls from "./Calls.ts";
import * as Client from "./Client.ts";
import * as Render from "./Render.ts";

const showHealthz = Render.answer(Healthz, (health) => [
  `alloco ${health.version}: ${health.status}`,
]);

const checkRows = (report: Catalog.NodeHealthReport) =>
  Render.table(
    ["CHECK", "STATUS", "RAN", "FOUND", "FIX"],
    Arr.map(report.checks, (check) => [
      check.id,
      check.status,
      Render.when(check.ranAt),
      check.found,
      Render.orDash(check.fix),
    ]),
  );

const showNodeHealth = Render.answer(Catalog.NodeHealthSnapshot, (snapshot) =>
  checkRows(snapshot.report),
);
const showReport = Render.answer(Catalog.NodeHealthReport, checkRows);

/** The full report names paths and fixes: it takes Node read. */
const REPORT_HINTS: Calls.Hints = {
  403: "the full health report takes Node read; `alloco health status` shows what any member may read (engine, gateway, headroom)",
};

const healthNode = Command.make("node", {}, () =>
  Effect.gen(function* () {
    const api = yield* Client.connect;
    const snapshot = yield* Calls.sendOn(
      api,
      (client) => client.catalog.getNodeHealth(),
      REPORT_HINTS,
    );
    yield* showNodeHealth(snapshot);
  }),
).pipe(
  Command.withDescription(
    "Show the full node health report with its fixes (Node read; others get health status instead)",
  ),
);

const healthRecheck = Command.make("recheck", {}, () =>
  Effect.gen(function* () {
    const api = yield* Client.connect;
    const report = yield* Calls.sendOn(
      api,
      (client) => client.runtime.recheckNodeHealth(),
      REPORT_HINTS,
    );
    yield* showReport(report);
  }),
).pipe(Command.withDescription("Re-run all node health checks now (Node full)"));

const showReady = Render.answer(Readiness, (ready: Readiness) => [
  `alloco ${ready.version}: ${ready.status}`,
  ...Render.table(
    ["CHECK", "READY", "DETAIL"],
    Arr.map(ready.checks, (check) => [check.name, check.ready ? "yes" : "no", check.detail]),
  ),
]);

const healthReady = Command.make("ready", {}, () =>
  Calls.read((api) => api.health.readyz(), showReady),
).pipe(Command.withDescription("Check full node readiness: store, engine, and gateway"));

const headroom = (amount: number | null, unit: string) =>
  amount === null ? "unknown" : `at least ${amount} ${unit}`;

const showNodeStatus = Render.answer(NodeStatusSnapshot, ({ status }) =>
  Render.fields([
    ["node", status.degraded ? "degraded" : "healthy"],
    ["engine", status.engineUp ? "up" : "down"],
    ["gateway", status.gatewayUp ? "up" : "down"],
    ["cpu left", headroom(status.headroom.cpuMillis, "millicores")],
    ["memory left", headroom(status.headroom.memoryMiB, "MiB")],
    ["disk left", headroom(status.headroom.diskMiB, "MiB")],
    ["checked", status.checkedAt === null ? "never" : Render.when(status.checkedAt)],
    ["observed", Render.when(status.observedAt)],
  ]),
);

const healthStatus = Command.make("status", {}, () =>
  Calls.read((api) => api.health.nodeStatus(), showNodeStatus),
).pipe(
  Command.withDescription(
    "Show whether the node is up and about how much room it has: engine, gateway, and CPU, memory and disk left in doubling steps (any member, or token holding a role; no findings)",
  ),
);

export const health = Command.make("health", {}, () =>
  Calls.read((api) => api.health.healthz(), showHealthz),
).pipe(
  Command.withDescription("Check node liveness, status and health checks"),
  Command.withSubcommands([healthReady, healthStatus, healthNode, healthRecheck]),
);
