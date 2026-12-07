import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";

import { useCapability } from "../api/capabilities.ts";
import { unitQuery, usePower, useUpdateUnit } from "../api/catalog.ts";
import type { Schemas } from "../api/client.ts";
import { keys } from "../api/keys.ts";
import { operationQuery } from "../api/operations.ts";
import { usePinned } from "../api/seen.ts";
import { Button } from "../ui/Button.tsx";
import { GatedButton } from "../ui/GatedButton.tsx";
import { Icon } from "../ui/Icons.tsx";
import { ProblemBanner } from "../ui/ProblemBanner.tsx";
import { Alert, AlertDescription, AlertTitle } from "../ui/reui/alert.tsx";
import { toast } from "../ui/Toaster.tsx";
import { holdPower } from "./PowerControls.tsx";
import { type Edit, finished, rebase, saveThenRestart, seedOf, type Outcome } from "./unitSave.ts";

type Unit = Schemas["Unit"];

const runsNow = (unit: Pick<Unit, "observedState">) => unit.observedState === "running";

const announce = (unit: Unit, outcome: Outcome, restarts: boolean) => {
  if (outcome.kind === "restarted") {
    toast("success", "Saved", `${unit.name} is restarting.`);
  } else if (outcome.kind === "saved" || outcome.kind === "restart-approval") {
    toast(
      "success",
      "Saved",
      restarts && runsNow(unit) ? `Restart ${unit.name} to apply your changes.` : undefined,
    );
  }
};

type Said =
  | Exclude<Outcome, { readonly kind: "stale" }>
  | {
      readonly kind: "rebased";
      readonly both: ReadonlyArray<string>;
    };

export const useUnitSave = (
  unit: Unit,
  { restarts, onDone }: { readonly restarts: boolean; readonly onDone: () => void },
) => {
  const client = useQueryClient();
  const update = useUpdateUnit(unit);
  const restart = usePower(unit.id, "restart", { inline: true });
  const [pending, setPending] = useState<"save" | "restart" | null>(null);
  const [outcome, setOutcome] = useState<Said | null>(null);
  const mounted = useRef(true);
  // oxlint-disable-next-line alloco/no-unreasoned-state-sync -- tracks mount lifetime so closing the dialog stops polling a staged edit operation.
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  // Pin the initial server snapshot so SSE updates do not silently advance the save revision. Rebase increments generation to re-seed the form.
  const before = usePinned(unit);
  const [seed, setSeed] = useState({ basis: unit, generation: 0 });
  const waitForOperation = async (operationId: string) => {
    while (mounted.current) {
      const { operation } = await client.fetchQuery({
        ...operationQuery(operationId),
        staleTime: 0,
        networkMode: "always",
      });
      if (operation.state === "done") {
        await client.invalidateQueries({ queryKey: keys.unit(unit.id) });
        return;
      }
      if (
        operation.state === "failed" ||
        operation.state === "cancelled" ||
        operation.state === "needs_attention"
      ) {
        await client.invalidateQueries({ queryKey: keys.unit(unit.id) });
        throw new Error(operation.error ?? "The change could not be saved.");
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  };
  const rebaseOnto = async (edit: Edit) => {
    const fresh = await client
      .fetchQuery({ ...unitQuery(unit.id), staleTime: 0, networkMode: "always" })
      .catch((error: unknown) => ({ error }));
    if ("error" in fresh) {
      setOutcome({ kind: "refused", error: fresh.error });
      return;
    }
    const rebased = rebase(edit, before.base, fresh.unit);
    before.rebase(fresh.unit);
    setSeed({ basis: seedOf(fresh.unit, rebased.edit), generation: seed.generation + 1 });
    setOutcome({ kind: "rebased", both: rebased.both });
  };
  const run = async (edit: Edit, withRestart: boolean) => {
    if (pending !== null) return;
    setPending(withRestart ? "restart" : "save");
    setOutcome(null);
    const next = await saveThenRestart(
      () => update.mutateAsync({ ...edit, revision: before.revision }),
      withRestart
        ? () =>
            holdPower(unit.id, "restart", () => restart.mutateAsync()) ??
            Promise.reject(new Error(`Another power action on ${unit.name} is still running.`))
        : null,
      waitForOperation,
    );
    if (!mounted.current) return;
    if (next.kind === "stale") await rebaseOnto(edit);
    if (!mounted.current) return;
    setPending(null);
    if (next.kind === "stale") return;
    announce(unit, next, restarts);
    if (finished(next)) onDone();
    else setOutcome(next);
  };
  return {
    unit,
    restarts,
    run,
    pending,
    outcome,
    basis: seed.basis,
    generation: seed.generation,
  };
};

export type UnitSave = ReturnType<typeof useUnitSave>;

/** Seeds a form draft from the pinned basis; ignores drafts from older generations after a stale-revision rebase. */
export const useSeeded = <T,>(save: UnitSave, seed: (unit: Unit) => T) => {
  const [typed, setTyped] = useState<{ readonly generation: number; readonly value: T } | null>(
    null,
  );
  const value = typed?.generation === save.generation ? typed.value : seed(save.basis);
  const set = (next: T) => setTyped({ generation: save.generation, value: next });
  return [value, set] as const;
};

const listed = (words: ReadonlyArray<string>) =>
  words.length <= 1
    ? (words[0] ?? "")
    : `${words.slice(0, -1).join(", ")} and ${words.at(-1) ?? ""}`;

const rebasedWords = (name: string, both: ReadonlyArray<string>) => ({
  title: `${name} changed while you were editing`,
  detail:
    both.length === 0
      ? "Your edits are merged with the latest settings. Review before saving."
      : `Your edits to ${listed(both)} conflict with the latest settings. Review before saving over them.`,
});

export function SaveNotice({ save }: { readonly save: UnitSave }) {
  const { outcome, unit } = save;
  if (outcome === null) return null;
  if (outcome.kind === "rebased") {
    const words = rebasedWords(unit.name, outcome.both);
    return (
      <Alert variant="warning">
        <Icon name="alert" />
        <AlertTitle>{words.title}</AlertTitle>
        <AlertDescription>{words.detail}</AlertDescription>
      </Alert>
    );
  }
  if (outcome.kind === "restart-failed") {
    return (
      <div className="flex flex-col gap-3">
        <Alert variant="warning">
          <Icon name="restart" />
          <AlertTitle>Saved, but {unit.name} did not restart</AlertTitle>
          <AlertDescription>Retry restarting {unit.name} to apply your changes.</AlertDescription>
        </Alert>
        <ProblemBanner error={outcome.error} title="Could not restart" />
      </div>
    );
  }
  return outcome.kind === "refused" ? <ProblemBanner error={outcome.error} /> : null;
}

export function SaveFooter({
  save,
  valid,
  edit,
  formId,
  onClose,
}: {
  readonly save: UnitSave;
  readonly valid: boolean;
  readonly edit: () => Edit | null;
  readonly formId?: string;
  readonly onClose: () => void;
}) {
  const { unit, pending, outcome } = save;
  const restartGate = useCapability(
    save.restarts && runsNow(unit) ? { action: "power.restart", targets: { unit: unit.id } } : null,
  );
  if (outcome?.kind === "restart-failed") return <Button onClick={onClose}>Close</Button>;
  const send = (restart: boolean) => {
    const built = edit();
    if (built !== null) void save.run(built, restart);
  };
  const busy = pending !== null;
  return (
    <>
      <Button variant="ghost" disabled={busy} onClick={onClose}>
        Cancel
      </Button>
      {save.restarts && runsNow(unit) ? (
        <GatedButton
          gate={restartGate}
          variant="outline"
          disabled={!valid || busy}
          loading={pending === "restart"}
          onClick={() => send(true)}
        >
          <Icon name="restart" />
          Save & restart
        </GatedButton>
      ) : null}
      <Button
        variant="default"
        disabled={!valid || busy}
        loading={pending === "save"}
        {...(formId === undefined
          ? { onClick: () => send(false) }
          : { type: "submit" as const, form: formId })}
      >
        Save
      </Button>
    </>
  );
}
