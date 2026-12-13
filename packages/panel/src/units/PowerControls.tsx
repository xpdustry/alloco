import { useSyncExternalStore } from "react";

import { useCapability } from "../api/capabilities.ts";
import { usePower, type PowerVerb } from "../api/catalog.ts";
import type { Schemas } from "../api/client.ts";
import { GatedButton } from "../ui/GatedButton.tsx";
import { Icon, type IconName } from "../ui/Icons.tsx";
import { isActive } from "./UnitState.tsx";

type Unit = Schemas["Unit"];

const inFlight = new Map<string, PowerVerb>();
const listeners = new Set<() => void>();
const notify = () => {
  for (const listener of listeners) listener();
};
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

/** Acquires unit's cross-component power lock for the duration of work; returns undefined if locked. The lock outlives the calling component until work settles. */
export const holdPower = <A,>(unit: string, verb: PowerVerb, work: () => Promise<A>) => {
  if (inFlight.has(unit)) return undefined;
  inFlight.set(unit, verb);
  notify();
  return (async () => work())().finally(() => {
    inFlight.delete(unit);
    notify();
  });
};

export const usePowerLock = (unit: string) =>
  useSyncExternalStore(subscribe, () => inFlight.get(unit));

export const useUnitPower = (unit: string, verb: PowerVerb) => {
  const power = usePower(unit, verb);
  const running = usePowerLock(unit);
  // The lock settles even if this button unmounts on state change; the mutation cache toasts failures.
  const run = () => void holdPower(unit, verb, () => power.mutateAsync())?.catch(() => undefined);
  return { run, pending: running === verb, locked: running !== undefined };
};

export const POWER_ACTIONS: Readonly<
  Record<
    PowerVerb,
    { readonly label: string; readonly icon: IconName; readonly action: Schemas["Action"] }
  >
> = {
  start: { label: "Start", icon: "play", action: "power.start" },
  stop: { label: "Stop", icon: "stop", action: "power.stop" },
  restart: { label: "Restart", icon: "restart", action: "power.restart" },
  "cancel-wait": { label: "Start now", icon: "play", action: "power.start" },
};

export const isDestructivePower = (verb: PowerVerb) => verb === "stop" || verb === "restart";

const VARIANTS: Readonly<Record<PowerVerb, "default" | "outline">> = {
  start: "default",
  stop: "outline",
  restart: "outline",
  "cancel-wait": "outline",
};

function PowerButton({ unit, verb }: { readonly unit: Unit; readonly verb: PowerVerb }) {
  const { label, icon, action } = POWER_ACTIONS[verb];
  const gate = useCapability({ action, targets: { unit: unit.id } });
  const power = useUnitPower(unit.id, verb);
  return (
    <GatedButton
      gate={gate}
      size="sm"
      variant={VARIANTS[verb]}
      className="max-sm:h-11 max-sm:w-full max-sm:px-1 pointer-coarse:h-11 sm:pointer-coarse:px-3"
      loading={power.pending}
      disabled={power.locked}
      onClick={power.run}
    >
      <Icon name={icon} />
      {label}
    </GatedButton>
  );
}

export const verbsFor = (unit: Unit): ReadonlyArray<PowerVerb> => {
  if (unit.observedState === "waiting") return ["cancel-wait", "stop"];
  if (unit.observedState === "running") return ["restart", "stop"];
  return isActive(unit.observedState) ? ["stop"] : ["start"];
};

export function PowerControls({ unit }: { readonly unit: Unit }) {
  return verbsFor(unit).map((verb) => <PowerButton key={verb} unit={unit} verb={verb} />);
}
