import { ArrowLeftRight, ChevronDown, Power, Terminal } from "lucide-react";

import type { Schemas } from "../api/client.ts";
import { consoleOf } from "../console/interactive.ts";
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

export function MobilePowerButton({
  unit,
  header = false,
  onOpen,
}: {
  readonly unit: Unit;
  readonly header?: boolean;
  readonly onOpen: () => void;
}) {
  const busy = usePowerLock(unit.id) !== undefined;
  const config = unit.config;
  const notice =
    header && config?.pendingRestart ? restartLabel(config.pendingRestartReasons) : null;
  const label = header ? `Power actions, ${unit.name}` : "Power actions";
  return (
    <button
      type="button"
      onClick={onOpen}
      aria-label={notice ? `${label}, ${notice}` : label}
      aria-haspopup="dialog"
      className={cn(
        header
          ? ROUND
          : "inline-flex size-11 shrink-0 items-center justify-center rounded-xl bg-secondary text-foreground focus-ring hover:bg-accent active:bg-accent",
        notice && "border-warning-border text-warning-foreground",
      )}
    >
      {busy ? (
        <Spinner className="size-4.5" />
      ) : (
        <Power className={header ? undefined : "size-5"} aria-hidden />
      )}
    </button>
  );
}

export function MobileServerDock({
  unit,
  consoleAllowed,
  onConsole,
  onPower,
}: {
  readonly unit: Unit;
  readonly consoleAllowed: boolean;
  readonly onConsole: () => void;
  readonly onPower: () => void;
}) {
  const jump = useServerJump();

  const consoleLabel = consoleOf(unit).label;

  return (
    <div className="sticky bottom-0 z-20 shrink-0 bg-background in-data-keyboard:hidden">
      <div
        role="region"
        aria-label="Server actions"
        className="flex items-center gap-2 border-t border-border bg-card/95 px-3 mobile-dock backdrop-blur"
      >
        <button
          type="button"
          onClick={jump}
          aria-haspopup="dialog"
          className="flex h-11 min-w-0 flex-1 items-center justify-center gap-2 rounded-xl bg-secondary px-2 text-sm font-medium text-foreground focus-ring hover:bg-accent active:bg-accent"
        >
          <ArrowLeftRight className="size-4.5 shrink-0" aria-hidden />
          <span>Switch</span>
        </button>
        {consoleAllowed ? (
          <button
            type="button"
            onClick={onConsole}
            aria-label={consoleLabel}
            className="inline-flex size-11 shrink-0 items-center justify-center rounded-xl bg-secondary text-foreground focus-ring hover:bg-accent active:bg-accent"
          >
            <Terminal className="size-5" aria-hidden />
          </button>
        ) : null}
        <MobilePowerButton unit={unit} onOpen={onPower} />
      </div>
    </div>
  );
}
