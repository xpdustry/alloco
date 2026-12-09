import { RotateCcw } from "lucide-react";

import { useCapability } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import { Button } from "../ui/Button.tsx";
import { cn } from "../ui/cn.ts";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "../ui/reui/alert.tsx";
import { Badge } from "../ui/reui/badge.tsx";
import { useUnitPower } from "./PowerControls.tsx";

type Unit = Pick<Schemas["Unit"], "id" | "name" | "config">;

const restartNeeded = (unit: Pick<Schemas["Unit"], "config">) =>
  unit.config?.pendingRestart === true;

const REASONS: Readonly<Record<Schemas["PendingRestartReason"], string>> = {
  image: "image",
  process: "process settings",
  variables: "variables",
  mounts: "volume mounts",
  ports: "published ports",
  files: "managed files",
  limits_live_failed: "resource limits Docker did not take live",
  startup_memory_flags: "memory start settings",
};

const restartText = (unit: Unit) => {
  const reasons = unit.config?.pendingRestartReasons.map((reason) => REASONS[reason]) ?? [];
  return `Restart ${unit.name} to apply saved changes (${reasons.join(", ")}). Automatic restarts apply them too.`;
};

export function RestartBadge({
  unit,
  className,
}: {
  readonly unit: Unit;
  readonly className?: string;
}) {
  if (!restartNeeded(unit)) return null;
  return (
    <Badge variant="warning-light" className={cn("gap-1", className)} title={restartText(unit)}>
      <RotateCcw aria-hidden className="size-3" />
      Restart needed
    </Badge>
  );
}

function RestartNow({ unit }: { readonly unit: Unit }) {
  const gate = useCapability({ action: "power.restart", targets: { unit: unit.id } });
  const power = useUnitPower(unit.id, "restart");
  if (!gate.allowed) return null;
  return (
    <AlertAction>
      <Button size="sm" loading={power.pending} disabled={power.locked} onClick={power.run}>
        <RotateCcw />
        Restart now
      </Button>
    </AlertAction>
  );
}

export function RestartAlert({ unit }: { readonly unit: Unit }) {
  if (!restartNeeded(unit)) return null;
  return (
    <Alert variant="warning">
      <RotateCcw />
      <AlertTitle>Restart needed</AlertTitle>
      <AlertDescription>{restartText(unit)}</AlertDescription>
      <RestartNow unit={unit} />
    </Alert>
  );
}
