import { ChevronRight } from "lucide-react";
import { useState } from "react";

import { useCapability } from "../api/capabilities.ts";
import type { PowerVerb } from "../api/catalog.ts";
import type { Schemas } from "../api/client.ts";
import { BottomSheet, SheetBody } from "../ui/BottomSheet.tsx";
import { Button } from "../ui/Button.tsx";
import { cn } from "../ui/cn.ts";
import { Icon } from "../ui/Icons.tsx";
import { Spinner } from "../ui/shadcn/spinner.tsx";
import { imageActionKind, RedeployDialog } from "./ImageCard.tsx";
import { RecipeRunDialog } from "./Maintenance.tsx";
import { isDestructivePower, POWER_ACTIONS, useUnitPower, verbsFor } from "./PowerControls.tsx";
import { RestartChanges } from "./RestartNeeded.tsx";
import { unitView } from "./UnitState.tsx";

type Unit = Schemas["Unit"];

const CONFIRM_TEXT: Readonly<Record<"stop" | "restart", string>> = {
  stop: "Running processes and active connections on this server will stop.",
  restart: "Active connections will be interrupted while the server restarts.",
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
      <SheetBody description={CONFIRM_TEXT[verb]}>
        {gate.allowed ? null : <p className="text-xs text-destructive-foreground">{gate.reason}</p>}
      </SheetBody>
      <div className="flex shrink-0 gap-2 border-t px-4 pt-3 phone-sheet-bottom">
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
  // Reset on entry even if an interrupted close never finishes animating.
  const [wasOpen, setWasOpen] = useState(open);
  if (wasOpen !== open) {
    setWasOpen(open);
    if (open) setConfirming(null);
  }
  const verbs = verbsFor(unit);
  const activeConfirm = confirming !== null && verbs.includes(confirming) ? confirming : null;
  const imageKind = imageActionKind(unit);
  const view = unitView(unit);

  const close = () => onOpenChange(false);

  const handleTrigger = (verb: PowerVerb, run: () => void) => {
    if (verb === "stop" || verb === "restart") {
      setConfirming(verb);
      return;
    }
    run();
    close();
  };

  return (
    <>
      <BottomSheet
        title={
          activeConfirm === null ? unit.name : `${POWER_ACTIONS[activeConfirm].label} ${unit.name}?`
        }
        open={open}
        onClose={close}
      >
        {activeConfirm !== null ? (
          <ConfirmPowerStep
            unit={unit}
            verb={activeConfirm}
            onBack={() => setConfirming(null)}
            onDone={close}
          />
        ) : (
          <SheetBody description={view.label} footerless>
            {unit.config?.pendingRestart === true ? (
              <div className="-mt-2 mb-3 text-sm text-muted-foreground">
                <RestartChanges reasons={unit.config.pendingRestartReasons} />
              </div>
            ) : null}
            <div className="-mx-4 divide-y border-t">
              {verbs.map((verb) => (
                <PowerActionRow key={verb} unit={unit} verb={verb} onTrigger={handleTrigger} />
              ))}
              {imageKind === null ? null : (
                <ImageLifecycleRow
                  unit={unit}
                  kind={imageKind}
                  onOpen={() => {
                    close();
                    setImageModal(imageKind);
                  }}
                />
              )}
            </div>
          </SheetBody>
        )}
      </BottomSheet>
      {imageModal === "update" ? (
        <RecipeRunDialog unit={unit} verb="update" onClose={() => setImageModal(null)} />
      ) : null}
      {imageModal === "redeploy" ? (
        <RedeployDialog unit={unit} onClose={() => setImageModal(null)} />
      ) : null}
    </>
  );
}
