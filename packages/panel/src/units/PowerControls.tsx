import { useSyncExternalStore } from "react";

import { useCapability } from "../api/capabilities.ts";
import { usePower, type PowerVerb } from "../api/catalog.ts";
import type { Schemas } from "../api/client.ts";
import { ConfirmDialog } from "../ui/ConfirmDialog.tsx";
import { GatedButton } from "../ui/GatedButton.tsx";
import { Icon, type IconName } from "../ui/Icons.tsx";
import { RestartChanges } from "./RestartNeeded.tsx";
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

function PowerButton({
  unit,
  verb,
  onReview,
}: {
  readonly unit: Unit;
  readonly verb: PowerVerb;
  readonly onReview: () => void;
}) {
  const review = verb === "restart" && unit.config?.pendingRestart;
  const { label, icon, action } = POWER_ACTIONS[verb];
  const gate = useCapability({ action, targets: { unit: unit.id } });
  const power = useUnitPower(unit.id, verb);
  return (
    <GatedButton
      gate={gate}
      size="toolbar"
      variant={VARIANTS[verb]}
      loading={power.pending}
      disabled={power.locked}
      aria-haspopup={review ? "dialog" : undefined}
      onClick={review ? onReview : power.run}
    >
      <Icon name={icon} />
      {label}
    </GatedButton>
  );
}

export function RestartReview({
  unit,
  onClose,
}: {
  readonly unit: Unit;
  readonly onClose: () => void;
}) {
  const gate = useCapability({ action: "power.restart", targets: { unit: unit.id } });
  const power = useUnitPower(unit.id, "restart");
  const config = unit.config;
  const pending = config?.pendingRestart && verbsFor(unit).includes("restart");
  return (
    <ConfirmDialog
      title={`Restart ${unit.name}?`}
      confirmLabel="Restart server"
      pending={power.pending}
      confirmDisabled={!pending || !gate.allowed || power.locked}
      onClose={onClose}
      onConfirm={() => {
        power.run();
        onClose();
      }}
    >
      {config?.pendingRestart ? (
        <RestartChanges reasons={config.pendingRestartReasons} />
      ) : (
        <p>No changes are waiting for a restart.</p>
      )}
      {pending ? (
        <p>{gate.allowed ? "Restarting interrupts active connections." : gate.reason}</p>
      ) : null}
    </ConfirmDialog>
  );
}

export const verbsFor = (unit: Unit): ReadonlyArray<PowerVerb> => {
  if (unit.observedState === "waiting") return ["cancel-wait", "stop"];
  if (unit.observedState === "running") return ["restart", "stop"];
  return isActive(unit.observedState) ? ["stop"] : ["start"];
};

export function PowerControls({
  unit,
  onReview,
}: {
  readonly unit: Unit;
  readonly onReview: () => void;
}) {
  return verbsFor(unit).map((verb) => (
    <PowerButton key={verb} unit={unit} verb={verb} onReview={onReview} />
  ));
}
