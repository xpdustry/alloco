import { Info, RotateCcw } from "lucide-react";

import { useCapability } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import { Badge as Chip } from "../ui/Badge.tsx";
import { Button } from "../ui/Button.tsx";
import { cn } from "../ui/cn.ts";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "../ui/reui/alert.tsx";
import { Badge } from "../ui/reui/badge.tsx";
import { Tooltip } from "../ui/Tooltip.tsx";
import { useUnitPower } from "./PowerControls.tsx";
import { restartChips, restartNoteText, restartTitle } from "./restart.ts";

type Unit = Pick<Schemas["Unit"], "id" | "name" | "config">;

const reasonsOf = (unit: Unit) =>
  unit.config?.pendingRestart === true ? unit.config.pendingRestartReasons : null;

export function RestartBadge({
  unit,
  className,
}: {
  readonly unit: Unit;
  readonly className?: string;
}) {
  const reasons = reasonsOf(unit);
  if (reasons === null) return null;
  return (
    <Tooltip content={`${restartTitle(reasons)}: ${restartChips(reasons).join(", ")}.`}>
      <Badge variant="warning-light" className={cn("gap-1", className)}>
        <RotateCcw aria-hidden className="size-3" />
        Restart needed
      </Badge>
    </Tooltip>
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
  const reasons = reasonsOf(unit);
  if (reasons === null) return null;
  return (
    <Alert variant="warning">
      <RotateCcw />
      <AlertTitle>{restartTitle(reasons)}</AlertTitle>
      <AlertDescription>
        <ul aria-label="Changes to apply" className="flex flex-wrap gap-1.5">
          {restartChips(reasons).map((chip) => (
            <li key={chip}>
              <Chip tone="outline">{chip}</Chip>
            </li>
          ))}
        </ul>
        <p className="text-xs">Saved, not running yet. Automatic restarts apply them too.</p>
      </AlertDescription>
      <RestartNow unit={unit} />
    </Alert>
  );
}

/** Advisories the next restart settles on its own: never a warning, and never an alert. */
export function RestartNotes({ unit }: { readonly unit: Unit }) {
  const notes = unit.config?.restartNotes ?? [];
  return notes.map((note) => (
    <Alert key={note.code} variant="info" role="status">
      <Info />
      <AlertDescription>{restartNoteText(note)}</AlertDescription>
    </Alert>
  ));
}
