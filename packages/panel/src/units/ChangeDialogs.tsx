import { type ReactNode, useState } from "react";

import { useOrgUsageIfReadable } from "../api/catalog.ts";
import type { Schemas } from "../api/client.ts";
import { same } from "../api/seen.ts";
import { limitsDraftOf, limitsOf } from "../org/budget.ts";
import { LimitSliders } from "../org/LimitSliders.tsx";
import { processesProblem } from "../projects/limits.ts";
import { cn } from "../ui/cn.ts";
import { Dialog } from "../ui/Dialog.tsx";
import { Checkbox, Field, Input } from "../ui/Field.tsx";
import { customized, ProcessAdvanced, TextArgs } from "./ProcessFields.tsx";
import { processDraftOf, processEditProblem, processInput, shmProblem } from "./processText.ts";
import { orderOptions, sameOrder, toggled, type OrderedServer } from "./startOrder.ts";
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
      <div className="grid gap-4 sm:grid-cols-3">
        <div className="empty:hidden sm:col-span-3">
          <SaveNotice save={save} />
        </div>
        {children}
      </div>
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
  servers,
  shared,
  outsideNames,
  onClose,
}: {
  readonly unit: Unit;
  readonly servers: ReadonlyArray<OrderedServer>;
  readonly shared: ReadonlySet<string>;
  readonly outsideNames: ReadonlyMap<string, string>;
  readonly onClose: () => void;
}) {
  const save = useUnitSave(unit, { restarts: false, onDone: onClose });
  const [selected, setSelected] = useSeeded<ReadonlyArray<string>>(
    save,
    (basis) => basis.startsAfter,
  );
  const [search, setSearch] = useState("");
  const needle = search.trim().toLowerCase();
  const choices = orderOptions(servers, save.basis, selected, shared, outsideNames);
  const visible = choices.filter(({ name, project }) =>
    `${project} ${name}`.toLowerCase().includes(needle),
  );
  return (
    <EditDialog
      save={save}
      title="Edit start order"
      description="Wait for these servers on the next start. If a readiness check times out, startup continues."
      valid={!sameOrder(selected, save.original.startsAfter)}
      edit={() => ({ startsAfter: [...selected] })}
      onClose={onClose}
    >
      {choices.length === 0 ? (
        <p className="text-sm text-muted-foreground sm:col-span-3">No other servers available.</p>
      ) : (
        <div className="flex min-w-0 flex-col gap-2 sm:col-span-3">
          <div className="flex min-w-0 items-center gap-3">
            <Input
              type="search"
              aria-label="Find a server or project"
              placeholder="Find server…"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
            />
            <span className="shrink-0 text-xs text-muted-foreground tabular-nums" role="status">
              {selected.length} selected
            </span>
          </div>
          <ul
            aria-label="Wait for"
            className={cn("max-h-80 overflow-y-auto", choices.length > 8 && "h-80")}
          >
            {visible.map(({ id, name, project, loops }) => (
              <li key={id}>
                <Checkbox
                  className="flex w-full rounded-md p-2 hover:bg-muted pointer-coarse:py-3"
                  label={
                    <span className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2 gap-y-0.5 wrap-anywhere">
                      <span className="font-medium">{name}</span>
                      {project ? (
                        <span className="text-xs text-muted-foreground">{project}</span>
                      ) : null}
                      {loops ? (
                        <span className="ml-auto text-xs text-muted-foreground">
                          Already waits for {unit.name}
                        </span>
                      ) : null}
                    </span>
                  }
                  checked={selected.includes(id)}
                  disabled={loops && !selected.includes(id)}
                  onCheckedChange={() => setSelected(toggled(selected, id))}
                />
              </li>
            ))}
            {visible.length === 0 ? (
              <li className="p-4 text-center text-sm text-muted-foreground">No matching servers</li>
            ) : null}
          </ul>
        </div>
      )}
    </EditDialog>
  );
}
