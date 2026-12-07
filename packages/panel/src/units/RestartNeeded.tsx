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

export function RestartBadge({
  unit,
  className,
}: {
  readonly unit: Unit;
  readonly className?: string;
}) {
  if (!restartNeeded(unit)) return null;
  return (
    <Badge
      variant="warning-light"
      className={cn("gap-1", className)}
      title={`Restart ${unit.name} to apply saved changes. Automatic restarts apply them too.`}
    >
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
      <AlertDescription>
        Restart {unit.name} to apply saved changes. Automatic restarts apply them too.
      </AlertDescription>
      <RestartNow unit={unit} />
    </Alert>
  );
}
