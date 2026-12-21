import { type ReactNode, useState } from "react";

import { useOrgUsageIfReadable } from "../api/catalog.ts";
import type { Schemas } from "../api/client.ts";
import { same } from "../api/seen.ts";
import { limitsDraftOf, limitsOf } from "../org/budget.ts";
import { LimitSliders } from "../org/LimitSliders.tsx";
import { processesProblem } from "../projects/limits.ts";
import type { ProjectUnits } from "../projects/orgUnits.ts";
import type { SharedServer } from "../shares/shares.ts";
import { Dialog } from "../ui/Dialog.tsx";
import { Field, Input } from "../ui/Field.tsx";
import { Frozen } from "../ui/FormSurface.tsx";
import { customized, ProcessAdvanced, TextArgs } from "./ProcessFields.tsx";
import { processDraftOf, processEditProblem, processInput, shmProblem } from "./processText.ts";
import { ServerTree } from "./ServerTree.tsx";
import { pickGroups, sameOrder } from "./startOrder.ts";
import type { Edit } from "./unitSave.ts";
import { SaveFooter, SaveNotice, useSeeded, useUnitSave, type UnitSave } from "./UnitSave.tsx";

type Unit = Schemas["Unit"];

function EditDialog({
  save,
  title,
  description,
  valid,
  edit,
  onClose,
  children,
}: {
  readonly save: UnitSave;
  readonly title: string;
  readonly description: string;
  readonly valid: boolean;
  readonly edit: () => Edit;
  readonly onClose: () => void;
  readonly children: ReactNode;
}) {
  return (
    <Dialog
      open
      onClose={onClose}
      title={title}
      description={description}
      dismissible={save.pending === null}
      footer={<SaveFooter save={save} valid={valid} edit={edit} onClose={onClose} />}
    >
      <Frozen pending={save.pending !== null}>
        <div className="grid gap-4 sm:grid-cols-3">
          <div className="empty:hidden sm:col-span-3">
            <SaveNotice save={save} />
          </div>
          {children}
        </div>
      </Frozen>
    </Dialog>
  );
}

const limitsDraft = (limits: Schemas["UnitLimits"]) => ({
  ...limitsDraftOf(limits),
  processes: String(limits.pidsLimit),
});

/** Preserves exact server limit values for untouched fields so rounded display units do not cause unintended changes. */
const exactLimits = (
  basis: Schemas["UnitLimits"],
  draft: ReturnType<typeof limitsDraft>,
): Schemas["UnitLimits"] => {
  const seeded = limitsDraft(basis);
  const asked = limitsOf(draft);
  return {
    cpuMillis: draft.cores === seeded.cores ? basis.cpuMillis : asked.cpuMillis,
    memoryMiB: draft.memoryGiB === seeded.memoryGiB ? basis.memoryMiB : asked.memoryMiB,
    pidsLimit: Number(draft.processes),
  };
};

export function LimitsDialog({
  org,
  unit,
  onClose,
}: {
  readonly org: string;
  readonly unit: Unit;
  readonly onClose: () => void;
}) {
  const { usage } = useOrgUsageIfReadable(org);
  const save = useUnitSave(unit, { restarts: false, onDone: onClose });
  const [draft, setDraft] = useSeeded(save, (basis) => limitsDraft(basis.limits));
  const limits = exactLimits(save.basis.limits, draft);
  const shm = shmProblem(save.basis.config?.process?.shmSizeBytes, limits.memoryMiB);
  const retry = unit.config?.pendingRestartReasons.includes("limits_live_failed") === true;
  const valid =
    (retry || !same(limits, save.original.limits)) &&
    limits.cpuMillis > 0 &&
    limits.memoryMiB > 0 &&
    shm === null &&
    processesProblem(draft.processes) === null;
  const held = usage?.holds.find((hold) => hold.unitId === unit.id);
  return (
    <EditDialog
      save={save}
      title="Edit resources"
      description={
        retry ? "Save to retry applying these limits without restarting." : "No restart needed."
      }
      valid={valid}
      edit={() => ({ limits })}
      onClose={onClose}
    >
      <LimitSliders
        className="sm:col-span-3"
        usage={usage}
        own={held}
        draft={draft}
        memoryError={shm}
        onChange={setDraft}
      />
    </EditDialog>
  );
}

export function ProcessDialog({
  unit,
  process,
  onClose,
}: {
  readonly unit: Unit;
  readonly process: Schemas["UnitProcess"];
  readonly onClose: () => void;
}) {
  const save = useUnitSave(unit, { restarts: true, onDone: onClose });
  const shown = save.basis.config?.process ?? process;
  const [draft, setDraft] = useSeeded(save, (basis) =>
    processDraftOf(basis.config?.process ?? process),
  );
  const [opened] = useState(() => customized(draft));
  const problem = processEditProblem(shown, draft, save.basis.limits.memoryMiB);
  const input = processInput(shown, draft);
  return (
    <EditDialog
      save={save}
      title="Edit process"
      description={`Applies when ${unit.name} next starts or restarts.`}
      valid={input.image !== "" && problem === null && !same(input, save.original.config?.process)}
      edit={() => ({ process: input })}
      onClose={onClose}
    >
      <Field label="Image" className="sm:col-span-3">
        {(id) => (
          <Input
            id={id}
            className="font-mono"
            value={draft.image}
            onChange={(event) => setDraft({ ...draft, image: event.target.value })}
          />
        )}
      </Field>
      <TextArgs
        label="Command"
        value={draft.command}
        onChange={(command) => setDraft({ ...draft, command })}
      />
      <ProcessAdvanced
        text={draft}
        defaultOpen={opened}
        patch={(patch) => setDraft({ ...draft, ...patch })}
      />
      {problem === null ? null : (
        <p role="alert" className="text-xs text-destructive sm:col-span-3">
          {problem}
        </p>
      )}
    </EditDialog>
  );
}

export function StartOrderDialog({
  unit,
  rows,
  shared,
  outsideNames,
  onClose,
}: {
  readonly unit: Unit;
  readonly rows: ReadonlyArray<ProjectUnits>;
  readonly shared: ReadonlyArray<SharedServer>;
  readonly outsideNames: ReadonlyMap<string, string>;
  readonly onClose: () => void;
}) {
  const save = useUnitSave(unit, { restarts: false, onDone: onClose });
  const [selected, setSelected] = useSeeded<ReadonlyArray<string>>(
    save,
    (basis) => basis.startsAfter,
  );
  // One unpicked here stays listed, so it can be picked again.
  const keep = [...save.basis.startsAfter, ...selected];
  return (
    <EditDialog
      save={save}
      title="Edit start order"
      description="Wait for these servers on the next start. If a readiness check times out, startup continues."
      valid={!sameOrder(selected, save.original.startsAfter)}
      edit={() => ({ startsAfter: [...selected] })}
      onClose={onClose}
    >
      <div className="min-w-0 sm:col-span-3">
        <ServerTree
          label="Wait for"
          groups={pickGroups({ rows, unit, shared, keep, names: outsideNames })}
          selected={selected}
          onChange={setSelected}
        />
      </div>
    </EditDialog>
  );
}
