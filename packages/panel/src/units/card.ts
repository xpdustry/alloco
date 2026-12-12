import type { Schemas } from "../api/client.ts";
import type { DotTone } from "../ui/StatusDot.tsx";
import { unitView } from "./UnitState.tsx";

type Unit = Schemas["Unit"];

const HIGHLIGHT: Partial<Record<DotTone, string>> = {
  danger: "bg-destructive/8 hover:bg-destructive/12",
  warn: "bg-warning/6 hover:bg-warning/10",
};

export const cardOf = (unit: Unit) => {
  const { tone } = unitView(unit);
  return {
    tone,
    highlight: HIGHLIGHT[tone],
    // Keep progress hints like a pending dependency. Failure details live on the unit.
    note: tone === "busy" && unit.setup === null ? unit.runtime.cause : null,
  };
};
