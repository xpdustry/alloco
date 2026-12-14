import type { Schemas } from "../api/client.ts";

export const interactive = (unit: Schemas["Unit"]) =>
  unit.runtime.console ?? unit.config?.process?.console ?? unit.kind === "game";
