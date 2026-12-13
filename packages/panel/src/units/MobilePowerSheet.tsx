import { ChevronRight } from "lucide-react";
import { useState } from "react";

import { useCapability } from "../api/capabilities.ts";
import type { PowerVerb } from "../api/catalog.ts";
import type { Schemas } from "../api/client.ts";
import { Button } from "../ui/Button.tsx";
import { cn } from "../ui/cn.ts";
import { Icon } from "../ui/Icons.tsx";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "../ui/shadcn/sheet.tsx";
import { Spinner } from "../ui/shadcn/spinner.tsx";
import { imageActionKind, RedeployDialog } from "./ImageCard.tsx";
import { RecipeRunDialog } from "./Maintenance.tsx";
import { isDestructivePower, POWER_ACTIONS, useUnitPower, verbsFor } from "./PowerControls.tsx";
import { unitView } from "./UnitState.tsx";

type Unit = Schemas["Unit"];

const CONFIRM_TEXT: Readonly<Record<"stop" | "restart", (unit: Unit) => string>> = {
  stop: () => "Running processes and active connections on this server will stop.",
  restart: (unit) =>
    unit.config?.pendingRestart === true
      ? "Active connections will be interrupted and your saved changes will take effect."
      : "Active connections will be interrupted while the server restarts.",
};

function PowerActionRow({
  unit,
  verb,
  onTrigger,
}: {
  readonly unit: Unit;
  readonly verb: PowerVerb;
  readonly onTrigger: (verb: PowerVerb, run: () => void) => void;
}) {
  const { label, icon, action } = POWER_ACTIONS[verb];
  const gate = useCapability({ action, targets: { unit: unit.id } });
  const power = useUnitPower(unit.id, verb);
  const destructive = isDestructivePower(verb);
  const subtitle = !gate.allowed ? gate.reason : power.pending ? "In progress…" : undefined;
  return (
    <button
      type="button"
      disabled={!gate.allowed || power.locked}
      onClick={() => onTrigger(verb, power.run)}
      className={cn(
        "flex min-h-14 w-full items-center gap-3 px-4 py-3 text-left focus-ring-inset active:bg-accent disabled:pointer-events-none disabled:opacity-50",
        verb === "stop" && "text-destructive-foreground",
      )}
    >
      <span
        className={cn(
          "inline-flex size-5 shrink-0 items-center justify-center",
          verb !== "stop" && "text-muted-foreground",
        )}
      >
        {power.pending ? <Spinner className="size-4" /> : <Icon name={icon} className="size-4.5" />}
      </span>
      <span className="min-w-0 flex-1">
        <span className="block text-sm font-medium">{label}</span>
        {subtitle === undefined ? null : (
          <span className="block text-xs text-muted-foreground">{subtitle}</span>
        )}
      </span>
      {destructive ? (
        <ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden />
      ) : null}
    </button>
  );
}

function ImageLifecycleRow({
  unit,
  kind,
  onOpen,
}: {
  readonly unit: Unit;
  readonly kind: "update" | "redeploy";
  readonly onOpen: () => void;
}) {
  const gate = useCapability({
    action: kind === "update" ? "power.update" : "power.redeploy",
    targets: { unit: unit.id },
  });
  return (
    <button
      type="button"
      disabled={!gate.allowed}
      onClick={onOpen}
      className="flex min-h-14 w-full items-center gap-3 px-4 py-3 text-left focus-ring-inset active:bg-accent disabled:pointer-events-none disabled:opacity-50"
    >
      <span className="inline-flex size-5 shrink-0 items-center justify-center text-muted-foreground">
        <Icon name="refresh" className="size-4.5" />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block text-sm font-medium">
          {kind === "update" ? "Update" : "Redeploy"}
        </span>
        {gate.allowed ? null : (
          <span className="block text-xs text-muted-foreground">{gate.reason}</span>
        )}
      </span>
      <ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden />
    </button>
  );
}

function ConfirmPowerStep({
  unit,
  verb,
  onBack,
  onDone,
}: {
  readonly unit: Unit;
  readonly verb: "stop" | "restart";
  readonly onBack: () => void;
  readonly onDone: () => void;
}) {
  const { label, action } = POWER_ACTIONS[verb];
  const gate = useCapability({ action, targets: { unit: unit.id } });
  const power = useUnitPower(unit.id, verb);
  return (
    <>
      <SheetHeader className="shrink-0 gap-1 pr-12 pb-3">
        <SheetTitle className="wrap-anywhere">
          {label} {unit.name}?
        </SheetTitle>
        <SheetDescription>{CONFIRM_TEXT[verb](unit)}</SheetDescription>
        {gate.allowed ? null : <p className="text-xs text-destructive-foreground">{gate.reason}</p>}
      </SheetHeader>
      <div className="flex gap-2 border-t px-4 py-3">
        <Button variant="outline" className="h-11 flex-1" onClick={onBack}>
          Cancel
        </Button>
        <Button
          variant="destructive"
          className="h-11 flex-1"
          loading={power.pending}
          disabled={!gate.allowed || power.locked}
          onClick={() => {
            power.run();
            onDone();
          }}
        >
          {label} server
        </Button>
      </div>
    </>
  );
}

export function MobilePowerSheet({
  unit,
  open,
  onOpenChange,
}: {
  readonly unit: Unit;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}) {
  const [confirming, setConfirming] = useState<"stop" | "restart" | null>(null);
  const [imageModal, setImageModal] = useState<"update" | "redeploy" | null>(null);
  const verbs = verbsFor(unit);
  const activeConfirm = confirming !== null && verbs.includes(confirming) ? confirming : null;
  const imageKind = imageActionKind(unit);
  const view = unitView(unit);

  const handleOpenChange = (next: boolean) => {
    if (!next) setConfirming(null);
    onOpenChange(next);
  };

  const handleTrigger = (verb: PowerVerb, run: () => void) => {
    if (verb === "stop" || verb === "restart") {
      setConfirming(verb);
      return;
    }
    run();
    handleOpenChange(false);
  };

  return (
    <>
      <Sheet open={open} onOpenChange={handleOpenChange}>
        <SheetContent
          side="bottom"
          className="mobile-sheet gap-0 rounded-t-2xl [&_[data-slot=sheet-close]]:top-2 [&_[data-slot=sheet-close]]:right-2 [&_[data-slot=sheet-close]]:size-10"
        >
          {activeConfirm !== null ? (
            <ConfirmPowerStep
              unit={unit}
              verb={activeConfirm}
              onBack={() => setConfirming(null)}
              onDone={() => handleOpenChange(false)}
            />
          ) : (
            <>
              <SheetHeader className="shrink-0 gap-1 pr-12 pb-3">
                <SheetTitle className="wrap-anywhere">{unit.name}</SheetTitle>
                <SheetDescription className="flex flex-col gap-0.5">
                  <span>{view.label}</span>
                  {unit.config?.pendingRestart === true ? (
                    <span className="text-warning-foreground">
                      Restart needed to apply saved changes
                    </span>
                  ) : null}
                </SheetDescription>
              </SheetHeader>
              <div className="divide-y border-t">
                {verbs.map((verb) => (
                  <PowerActionRow key={verb} unit={unit} verb={verb} onTrigger={handleTrigger} />
                ))}
                {imageKind === null ? null : (
                  <ImageLifecycleRow
                    unit={unit}
                    kind={imageKind}
                    onOpen={() => {
                      handleOpenChange(false);
                      setImageModal(imageKind);
                    }}
                  />
                )}
              </div>
            </>
          )}
        </SheetContent>
      </Sheet>
      {imageModal === "update" ? (
        <RecipeRunDialog unit={unit} verb="update" onClose={() => setImageModal(null)} />
      ) : null}
      {imageModal === "redeploy" ? (
        <RedeployDialog unit={unit} onClose={() => setImageModal(null)} />
      ) : null}
    </>
  );
}
