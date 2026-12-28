import { Catalog } from "@alloco/contract";

import type { Verb } from "../api/serverCommands.ts";
import type { Tone } from "../ui/Badge.ts";
import type { IconName } from "../ui/Icons.ts";

type Unit = Catalog.Unit | Catalog.FleetUnit;

export interface UnitView {
  readonly label: string;
  readonly tone: Tone;
  readonly icon: IconName;
}

const STATES: Readonly<Record<NonNullable<Unit["observedState"]>, UnitView>> = {
  new: { label: "New", tone: "idle", icon: "pending" },
  waiting: { label: "Waiting", tone: "busy", icon: "clock" },
  installing: { label: "Installing", tone: "busy", icon: "loader" },
  building: { label: "Building", tone: "busy", icon: "loader" },
  updating: { label: "Updating", tone: "busy", icon: "loader" },
  starting: { label: "Starting", tone: "busy", icon: "loader" },
  running: { label: "Running", tone: "ok", icon: "play" },
  stopping: { label: "Stopping", tone: "busy", icon: "loader" },
  stopped: { label: "Stopped", tone: "idle", icon: "stop" },
  halted: { label: "Halted", tone: "danger", icon: "halted" },
};

const SETUPS: Readonly<Record<NonNullable<Unit["setup"]>["state"], UnitView>> = {
  running: { label: "Setting up", tone: "busy", icon: "loader" },
  needs_attention: { label: "Needs attention", tone: "warn", icon: "alert" },
  failed: { label: "Setup failed", tone: "danger", icon: "error" },
  cancelled: { label: "Setup cancelled", tone: "danger", icon: "error" },
  done: { label: "Set up", tone: "ok", icon: "play" },
};

const UNKNOWN: UnitView = { label: "Unknown", tone: "idle", icon: "pending" };

const UNEXPECTED: UnitView = { label: "Unexpected stop", tone: "warn", icon: "alert" };

/** A server that should run but does not: a restore stopped it on purpose, or something else did. */
const heldUp = ({ observedState, wantedState, runtime: { cause } }: Unit) => {
  if (observedState !== "stopped" || wantedState !== "running" || cause === null) return null;
  return cause === Catalog.STOPPED_FOR_RESTORE ? STATES.waiting : UNEXPECTED;
};

export const viewOf = (unit: Unit): UnitView => {
  if (unit.setup !== null) return SETUPS[unit.setup.state];
  return heldUp(unit) ?? (unit.observedState === null ? UNKNOWN : STATES[unit.observedState]);
};

export const isRunning = (unit: Unit) => unit.setup === null && unit.observedState === "running";

/** Whether it has a container: a server that waits or crashed runs no image. */
export const hasContainer = ({ observedState }: Unit) =>
  observedState === "starting" || observedState === "running" || observedState === "stopping";

export const isActive = ({ observedState }: Unit) =>
  observedState !== null &&
  observedState !== "stopped" &&
  observedState !== "halted" &&
  observedState !== "new";

export const needsAttention = (unit: Unit) => {
  const { tone } = viewOf(unit);
  return tone === "warn" || tone === "danger";
};

export const verbsOf = (unit: Unit): ReadonlyArray<Verb> => {
  if (unit.observedState === "waiting") return ["skip-wait", "stop"];
  if (unit.observedState === "running") return ["restart", "stop"];
  return isActive(unit) ? ["stop"] : ["start"];
};

export const POWER: Readonly<
  Record<Verb, { readonly label: string; readonly icon: IconName; readonly failure: string }>
> = {
  start: { label: "Start", icon: "play", failure: "Could not start the server" },
  stop: { label: "Stop", icon: "stop", failure: "Could not stop the server" },
  restart: { label: "Restart", icon: "restart", failure: "Could not restart the server" },
  "skip-wait": { label: "Start now", icon: "play", failure: "Could not start the server" },
};
