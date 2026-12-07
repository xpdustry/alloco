import type { PowerVerb } from "../api/catalog.ts";
import type { Schemas } from "../api/client.ts";
import { isActive, stateView, unitView } from "./UnitState.tsx";

type Unit = Schemas["Unit"];

const BUSY: ReadonlySet<Schemas["UnitState"] | null> = new Set([
  "installing",
  "building",
  "updating",
  "starting",
  "stopping",
]);

export interface CardAction {
  readonly verb: PowerVerb;
  readonly check: Schemas["Action"];
  readonly label: string;
  readonly busy: boolean;
}

export interface CardView {
  readonly frame: "off" | "halted" | "on";
  readonly note: { readonly text: string; readonly tone: "danger" | "muted" } | null;
  readonly action: CardAction | null;
}

const actionOf = (unit: Unit): CardAction | null => {
  const state = unit.observedState;
  if (unit.setup !== null && (unit.setup.state !== "failed" || unit.kind === "game")) return null;
  const busy = BUSY.has(state);
  const label = busy ? stateView(state).label : null;
  if (state === null || state === "new") return null;
  if (state === "running" && unit.config?.pendingRestart === true) {
    return { verb: "restart", check: "power.restart", label: "Restart", busy };
  }
  if (state === "waiting") {
    return { verb: "cancel-wait", check: "power.start", label: "Stop waiting", busy };
  }
  return isActive(state)
    ? { verb: "stop", check: "power.stop", label: label ?? "Stop", busy }
    : { verb: "start", check: "power.start", label: "Start", busy };
};

const noteOf = (unit: Unit): CardView["note"] => {
  const state = unit.observedState;
  if (unit.setup !== null) {
    const view = unitView(unit);
    return view.tone === "busy"
      ? { text: view.label, tone: "muted" }
      : { text: unit.setup.error ?? view.label, tone: "danger" };
  }
  if (state === "halted") {
    return { text: unit.runtime.cause ?? "Halted after 3 crashes in 10 minutes.", tone: "danger" };
  }
  if (state === "running" || !isActive(state)) return null;
  return { text: unit.runtime.cause ?? stateView(state).label, tone: "muted" };
};

const frameOf = (state: Schemas["UnitState"] | null): CardView["frame"] => {
  if (state === "halted") return "halted";
  return isActive(state) ? "on" : "off";
};

export const cardOf = (unit: Unit): CardView => ({
  frame:
    unit.setup !== null && unitView(unit).tone !== "busy" ? "halted" : frameOf(unit.observedState),
  note: noteOf(unit),
  action: actionOf(unit),
});
