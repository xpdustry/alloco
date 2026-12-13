import type { Schemas } from "../api/client.ts";
import { STATUS_HIGHLIGHT } from "../ui/StatusDot.tsx";
import { unitView } from "./UnitState.tsx";

type Unit = Schemas["Unit"];

export const cardOf = (unit: Unit) => {
  const { tone } = unitView(unit);
  return {
    tone,
    highlight: STATUS_HIGHLIGHT[tone],
    // Keep progress hints like a pending dependency. Failure details live on the unit.
    note: tone === "busy" && unit.setup === null ? unit.runtime.cause : null,
  };
};
