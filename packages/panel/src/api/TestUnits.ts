import { type Catalog, Ids } from "@alloco/contract";
import * as DateTime from "effect/DateTime";

const AT = DateTime.makeUnsafe("2026-12-01T12:00:00Z");

export const unitWith = (rest: Partial<Catalog.Unit> = {}): Catalog.Unit => ({
  id: Ids.UnitId.make("unt_3rjwbb"),
  projectId: Ids.ProjectId.make("prj_3rjwbb"),
  name: "survival",
  kind: "game",
  recipeId: null,
  bridgeIp: "10.0.0.2",
  limits: { cpuMillis: 2000, memoryMiB: 3072, pidsLimit: 512 },
  wantedState: "running",
  observedState: "running",
  runtime: {
    console: true,
    cause: null,
    runId: null,
    startedAt: AT,
    observedAt: AT,
    ready: true,
    readyAt: AT,
    readyLate: false,
    readinessProbe: null,
    deployId: null,
  },
  setup: null,
  config: null,
  startsAfter: [],
  revision: 3,
  createdAt: AT,
  ...rest,
});

export const fleetUnitOf = (unit: Catalog.Unit): Catalog.FleetUnit => ({ ...unit, icon: null });
