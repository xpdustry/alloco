import { CpuSet } from "@alloco/contract/pure";
import { useQuery } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";

import { useOrgUsageIfReadable } from "../api/catalog.ts";
import type { Schemas } from "../api/client.ts";
import { nodeCoresQuery } from "../api/node.ts";
import { CoreGrid, ToggleCell } from "../cores/CoreGrid.tsx";
import {
  idsOf,
  offeredPins,
  othersOn,
  pinnerName,
  pinsProblem,
  togglePin,
} from "../cores/coreMap.ts";
import { limitsDraftOf, limitsOf } from "../org/budget.ts";
import { LimitSliders } from "../org/LimitSliders.tsx";
import { processesProblem } from "../projects/limits.ts";
import { Button } from "../ui/Button.tsx";
import { Dialog } from "../ui/Dialog.tsx";
import { Checkbox, Field, Input } from "../ui/Field.tsx";
import { Loaded } from "../ui/Loaded.tsx";
import { customized, ProcessAdvanced, TextArgs } from "./ProcessFields.tsx";
import { processDraftOf, processEditProblem, processInput, shmProblem } from "./processText.ts";
import { choicesFor, outsideLabel, sameOrder, toggled, type OrderedServer } from "./startOrder.ts";
import type { Edit } from "./unitSave.ts";
import { SaveFooter, SaveNotice, useSeeded, useUnitSave, type UnitSave } from "./UnitSave.tsx";

type Unit = Schemas["Unit"];

function EditDialog({
  save,
  title,
  description,
  valid,
  edit,
  side,
  onClose,
  children,
}: {
  readonly save: UnitSave;
  readonly title: string;
  readonly description: string;
  readonly valid: boolean;
  readonly edit: () => Edit;
  readonly side?: "center" | "wide";
  readonly onClose: () => void;
  readonly children: ReactNode;
}) {
  return (
    <Dialog
      open
      onClose={onClose}
      title={title}
      description={description}
      {...(side === undefined ? {} : { side })}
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
  const valid =
    limits.cpuMillis > 0 &&
    limits.memoryMiB > 0 &&
    shm === null &&
    processesProblem(draft.processes) === null;
  const held = usage?.holds.find((hold) => hold.unitId === unit.id);
  return (
    <EditDialog
      save={save}
      title="Edit resources"
      description="No restart needed."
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

/** The other servers on the cores `pins` names, each with the cores it shares. */
const sharing = (
  map: Schemas["NodeCores"],
  pins: ReadonlyArray<number>,
  self: string,
): ReadonlyArray<string> => {
  const by = new Map<string, Array<number>>();
  for (const core of pins) {
    for (const pinner of othersOn(map, core, self)) {
      const name = pinnerName(pinner);
      by.set(name, [...(by.get(name) ?? []), core]);
    }
  }
  return [...by].map(([name, cores]) => `${name} (${CpuSet.format(cores)})`);
};

export function PinGrid({
  map,
  self,
  pins,
  onChange,
}: {
  readonly map: Schemas["NodeCores"];
  readonly self: string;
  readonly pins: ReadonlyArray<number>;
  readonly onChange: (pins: ReadonlyArray<number>) => void;
}) {
  const shared = sharing(map, pins, self);
  const kept = offeredPins(map, pins);
  const gone = pins.filter((core) => !kept.includes(core));
  return (
    <div className="flex flex-col gap-3 sm:col-span-3">
      <div className="flex items-center justify-between gap-3">
        <p className="text-sm tabular-nums" aria-live="polite">
          {kept.length === 0 ? "Any core" : `${kept.length} of ${map.count} cores`}
        </p>
        <Button variant="ghost" size="sm" disabled={kept.length === 0} onClick={() => onChange([])}>
          Unpin all
        </Button>
      </div>
      <CoreGrid
        cores={idsOf(map)}
        siblings={map.siblings}
        label="Pinned cores"
        cell={(core, size) => (
          <ToggleCell
            key={core}
            core={core}
            count={map.count}
            size={size}
            on={pins.includes(core)}
            others={othersOn(map, core, self)}
            onToggle={() => onChange(togglePin(pins, core))}
          />
        )}
      />
      <p className="text-xs text-muted-foreground">
        {shared.length === 0
          ? "A dot marks a core other servers are pinned to."
          : `Shares cores with ${shared.join(", ")}.`}
      </p>
      {gone.length === 0 ? null : (
        <p role="alert" className="text-xs text-destructive">
          {`${gone.length === 1 ? "Core" : "Cores"} ${CpuSet.format(gone)} ${gone.length === 1 ? "is" : "are"} no longer on this node: ${kept.length === 0 ? "saving unpins the server" : `saving drops ${gone.length === 1 ? "it" : "them"}`}.`}
        </p>
      )}
    </div>
  );
}

/** Pins a server to cores, or lets it run on any; applies on its next start. */
export function PinCoresDialog({
  unit,
  onClose,
}: {
  readonly unit: Unit;
  readonly onClose: () => void;
}) {
  const cores = useQuery(nodeCoresQuery);
  const save = useUnitSave(unit, { restarts: true, onDone: onClose });
  const [pins, setPins] = useSeeded(save, (basis): ReadonlyArray<number> => basis.cpuPins ?? []);
  const kept = cores.data === undefined ? pins : offeredPins(cores.data, pins);
  const problem = pinsProblem(kept, save.basis.limits.cpuMillis);
  return (
    <EditDialog
      save={save}
      title="Pin cores"
      description={`Only the cores you pick run ${unit.name}, within its CPU limit. Applies when it next starts or restarts.`}
      valid={problem === null && cores.data !== undefined}
      edit={() => ({ cpuPins: kept.length === 0 ? null : [...kept] })}
      side="wide"
      onClose={onClose}
    >
      <Loaded query={cores} className="sm:col-span-3">
        {(map) => <PinGrid map={map} self={unit.id} pins={pins} onChange={setPins} />}
      </Loaded>
      {problem === null ? null : (
        <p role="alert" className="text-xs text-destructive sm:col-span-3">
          {problem}
        </p>
      )}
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
      valid={input.image !== "" && problem === null}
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
  outside,
  shared,
  outsideNames,
  onClose,
}: {
  readonly unit: Unit;
  readonly servers: ReadonlyArray<OrderedServer>;
  readonly outside: ReadonlyArray<string>;
  readonly shared: ReadonlySet<string>;
  readonly outsideNames: ReadonlyMap<string, string>;
  readonly onClose: () => void;
}) {
  const save = useUnitSave(unit, { restarts: false, onDone: onClose });
  const [selected, setSelected] = useSeeded<ReadonlyArray<string>>(
    save,
    (basis) => basis.startsAfter,
  );
  const choices = choicesFor(servers, unit.id);
  return (
    <EditDialog
      save={save}
      title="Edit start order"
      description={`${unit.name} waits for these servers on its next start. No restart needed.`}
      valid={!sameOrder(selected, save.basis.startsAfter)}
      edit={() => ({ startsAfter: [...selected] })}
      onClose={onClose}
    >
      {choices.length === 0 && outside.length === 0 ? (
        <p className="text-sm text-muted-foreground sm:col-span-3">
          No other servers in this organisation.
        </p>
      ) : (
        <ul aria-label="Starts after" className="flex flex-col gap-2.5 sm:col-span-3">
          {outside.map((id) => (
            <li key={id} className="flex items-center justify-between gap-3">
              <Checkbox
                label={
                  <span className="truncate font-medium">
                    {outsideLabel(id, outsideNames.get(id), shared.has(id))}
                  </span>
                }
                checked={selected.includes(id)}
                onCheckedChange={() => setSelected(toggled(selected, id))}
              />
              <span className="shrink-0 text-xs text-muted-foreground">
                {shared.has(id) ? "Shared with this organisation" : "Outside this organisation"}
              </span>
            </li>
          ))}
          {choices.map(({ server, loops }) => (
            <li key={server.id} className="flex items-center justify-between gap-3">
              <Checkbox
                label={
                  <span className="flex min-w-0 items-baseline gap-2">
                    <span className="truncate font-medium">{server.name}</span>
                    <span className="truncate text-xs text-muted-foreground">{server.project}</span>
                  </span>
                }
                checked={selected.includes(server.id)}
                disabled={loops && !selected.includes(server.id)}
                onCheckedChange={() => setSelected(toggled(selected, server.id))}
              />
              {loops ? (
                <span className="shrink-0 text-xs text-muted-foreground">
                  Already waits for {unit.name}
                </span>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </EditDialog>
  );
}
