import { ChevronDown, Power } from "lucide-react";

import type { Schemas } from "../api/client.ts";
import { useServerJump } from "../navigation/ServerJump.tsx";
import { cn } from "../ui/cn.ts";
import { ROUND } from "../ui/ScreenHeader.tsx";
import { Spinner } from "../ui/shadcn/spinner.tsx";
import { usePowerLock } from "./PowerControls.tsx";
import { restartLabel } from "./restart.ts";

type Unit = Schemas["Unit"];

/** The server's name in the phone's header. It opens Jump, to switch server without going up. */
export function ServerSwitch({ unit }: { readonly unit: Unit }) {
  const jump = useServerJump();
  return (
    <button
      type="button"
      onClick={jump}
      aria-haspopup="dialog"
      aria-label={`Switch server, ${unit.name}`}
      className="touch-target flex max-w-full min-w-0 items-center gap-1 rounded-md focus-ring-inset active:bg-accent/50"
    >
      <span className="truncate">{unit.name}</span>
      <ChevronDown className="size-4 shrink-0 text-foreground/85" aria-hidden />
    </button>
  );
}

/** Power in the phone's header, amber while a restart is due. */
export function MobilePowerButton({
  unit,
  onOpen,
}: {
  readonly unit: Unit;
  readonly onOpen: () => void;
}) {
  const busy = usePowerLock(unit.id) !== undefined;
  const config = unit.config;
  const notice = config?.pendingRestart ? restartLabel(config.pendingRestartReasons) : null;
  const label = `Power actions, ${unit.name}`;
  return (
    <button
      type="button"
      onClick={onOpen}
      aria-label={notice ? `${label}, ${notice}` : label}
      aria-haspopup="dialog"
      className={cn(ROUND, notice && "border-warning-border text-warning-foreground")}
    >
      {busy ? <Spinner className="size-4.5" /> : <Power aria-hidden />}
    </button>
  );
}
