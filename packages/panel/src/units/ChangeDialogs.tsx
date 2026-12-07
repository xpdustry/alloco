import { type ReactNode } from "react";

import { useOrgUsageIfReadable } from "../api/catalog.ts";
import type { Schemas } from "../api/client.ts";
import { limitsDraftOf, limitsOf } from "../org/budget.ts";
import { LimitSliders } from "../org/LimitSliders.tsx";
import { processesProblem } from "../projects/limits.ts";
import { Dialog } from "../ui/Dialog.tsx";
import { Checkbox, Field, Input, Textarea } from "../ui/Field.tsx";
import { choicesFor, outsideLabel, sameOrder, toggled, type OrderedServer } from "./startOrder.ts";
import { SaveFooter, SaveNotice, useSeeded, useUnitSave, type UnitSave } from "./UnitSave.tsx";

type Unit = Schemas["Unit"];

/** Splits arguments by newline so spaces and quotes stay intact; arguments containing newlines survive only if untouched. */
export const argsOf = (text: string) => {
  const kept = text.replace(/\n+$/u, "");
  return kept === "" ? [] : kept.split("\n");
};

export const ARGS_HINT = "One argument per line. Leave blank to use the image default.";

type Edit = Omit<Schemas["UnitUpdate"], "revision">;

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
  const valid =
    limits.cpuMillis > 0 && limits.memoryMiB > 0 && processesProblem(draft.processes) === null;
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
        onChange={setDraft}
      />
    </EditDialog>
  );
}

const commandOf = (process: Schemas["UnitProcess"]) => (process.cmd ?? []).join("\n");

const cmdOf = (process: Schemas["UnitProcess"], command: string) => {
  if (command === commandOf(process)) return process.cmd;
  const args = argsOf(command);
  return args.length === 0 ? null : args;
};

export const processInput = (
  process: Schemas["UnitProcess"],
  image: string,
  command: string,
): Schemas["ProcessInput"] => {
  const named = image.trim();
  return {
    ...process,
    ...(named === process.image ? {} : { image: named, buildId: null }),
    cmd: cmdOf(process, command),
  };
};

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
  const [typed, setTyped] = useSeeded(save, (basis) => {
    const seeded = basis.config?.process ?? process;
    return { image: seeded.image, command: commandOf(seeded) };
  });
  const { image, command } = typed;
  const input = processInput(shown, image, command);
  return (
    <EditDialog
      save={save}
      title="Edit image and command"
      description={`Applies when ${unit.name} next starts or restarts.`}
      valid={input.image !== ""}
      edit={() => ({ process: input })}
      onClose={onClose}
    >
      <Field label="Image" className="sm:col-span-3">
        {(id) => (
          <Input
            id={id}
            className="font-mono"
            value={image}
            onChange={(event) => setTyped({ ...typed, image: event.target.value })}
          />
        )}
      </Field>
      <Field label="Command" className="sm:col-span-3" hint={ARGS_HINT}>
        {(id, hint) => (
          <Textarea
            id={id}
            rows={4}
            spellCheck={false}
            className="font-mono"
            value={command}
            aria-describedby={hint}
            onChange={(event) => setTyped({ ...typed, command: event.target.value })}
          />
        )}
      </Field>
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
