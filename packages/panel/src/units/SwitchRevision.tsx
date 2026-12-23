import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { useCapability } from "../api/capabilities.ts";
import { portsQuery, useUpdateUnit } from "../api/catalog.ts";
import type { Schemas } from "../api/client.ts";
import { operationQuery } from "../api/operations.ts";
import { recipeRevisionQuery, recipeRevisionsQuery } from "../api/orgAdmin.ts";
import { ProblemError, withheld } from "../api/problem.ts";
import { answered, dataOf, failureOf, remoteOf, type RemoteData } from "../api/remote.ts";
import { usePinned } from "../api/seen.ts";
import { managedFilesQuery } from "../api/storage.ts";
import { variablesQuery } from "../api/variables.ts";
import { OperationDetail } from "../operations/OperationDetail.tsx";
import { recipeHintOf, type RecipeVariable } from "../projects/recipeFacts.ts";
import { countsOf, diffLines } from "../recipes/diff.ts";
import { DiffLines } from "../recipes/DiffLines.tsx";
import { BulletList } from "../ui/BulletList.tsx";
import { Button } from "../ui/Button.tsx";
import { Callout } from "../ui/Callout.tsx";
import { Dialog } from "../ui/Dialog.tsx";
import { DialogCancel } from "../ui/DialogCancel.tsx";
import { Disclosure } from "../ui/Disclosure.tsx";
import { Field, Select } from "../ui/Field.tsx";
import { Icon } from "../ui/Icons.tsx";
import { ProblemBanner } from "../ui/ProblemBanner.tsx";
import { Spinner } from "../ui/shadcn/spinner.tsx";
import { RecipeValueInput } from "../variables/RecipeValueInput.tsx";
import {
  askedProblem,
  movePlanOf,
  startOf,
  valuesOf,
  type Asked,
  type MovePlan,
  type MovingServer,
} from "./recipeMove.ts";

type Unit = Schemas["Unit"];

type Summary = Schemas["RecipeRevisionSummary"];

const APPLIES = "Nothing restarts now. It applies at the next restart.";

/** The revision a server is set to, read by its id, and the newest revisions of its recipe. */
export const useStanding = (unit: Unit) => {
  const recipe = unit.recipeId ?? "";
  const pinned = unit.config?.pinnedRecipeRevisionId ?? null;
  const current = useQuery({
    ...recipeRevisionQuery(recipe, pinned ?? ""),
    enabled: recipe !== "" && pinned !== null,
  });
  const listed = useInfiniteQuery({ ...recipeRevisionsQuery(recipe), enabled: recipe !== "" });
  return {
    current: remoteOf(current, (data) => data),
    revisions: remoteOf(listed, (data) => data.pages[0]?.revisions ?? []),
  };
};

/** Shown to whoever may change the server's configuration and update it: what a move takes. */
export const useCanSwitch = (unit: Unit) => {
  const edit = useCapability({ action: "unit.update", targets: { unit: unit.id } });
  const update = useCapability({ action: "power.update", targets: { unit: unit.id } });
  return edit.allowed && update.allowed;
};

/** The node names the variable it refuses first: `KEY is required`, `KEY must be…`. */
const refusedKey = (error: unknown, keys: ReadonlyArray<string>) => {
  const detail = error instanceof ProblemError ? (error.detail ?? "") : "";
  return keys.find((key) => detail.startsWith(`${key} `)) ?? null;
};

const detailOf = (error: unknown) =>
  error instanceof ProblemError ? (error.detail ?? error.title) : null;

function YamlChanges({ before, after }: { readonly before: string; readonly after: string }) {
  const lines = diffLines(before, after);
  const counts = countsOf(lines);
  return (
    <Disclosure.Root>
      <Disclosure.Trigger className="group/yaml inline-flex w-fit items-center gap-1 rounded-md text-sm font-medium text-muted-foreground focus-ring hover:text-foreground data-panel-open:text-foreground pointer-coarse:min-h-11">
        <Icon
          name="chevronRight"
          className="size-4 duration-200 ease-panel group-data-panel-open/yaml:rotate-90 motion-safe:transition-transform"
        />
        YAML changes
        <span className="text-xs text-success tabular-nums">+{counts.added}</span>
        <span className="text-xs text-destructive tabular-nums">-{counts.removed}</span>
      </Disclosure.Trigger>
      <Disclosure.Panel className="pt-2">
        <DiffLines lines={lines} dual />
      </Disclosure.Panel>
    </Disclosure.Root>
  );
}

/** What the plan reads of the server; its project's variables may be withheld, which is no failure. */
const useMovingServer = (unit: Unit): RemoteData<MovingServer> => {
  const ownQuery = useQuery(variablesQuery({ kind: "unit", id: unit.id }));
  const projectQuery = useQuery({
    ...variablesQuery({ kind: "project", id: unit.projectId }),
    retry: false,
  });
  const own = remoteOf(ownQuery, (data) => data.variables);
  const project: RemoteData<ReadonlyArray<Schemas["Variable"]> | null> =
    projectQuery.isError && withheld(projectQuery.error)
      ? { state: "loaded", data: null }
      : remoteOf(projectQuery, (data) => data.variables);
  const files = remoteOf(useQuery(managedFilesQuery(unit.id)), (data) => data.files);
  const ports = remoteOf(useQuery(portsQuery(unit.id)), (data) => data.ports);
  const failure = failureOf([own, project, files, ports]);
  if (failure !== null) return { state: "failed", ...failure };
  if (!answered(own) || !answered(project) || !answered(files) || !answered(ports)) {
    return { state: "loading" };
  }
  const server = {
    name: unit.name,
    kind: unit.kind,
    own: own.data,
    project: project.data,
    mounts: unit.config?.mounts ?? [],
    ports: ports.data,
    files: files.data,
  };
  return { state: "loaded", data: server };
};

function MovedDialog({
  unit,
  number,
  operation,
  onClose,
}: {
  readonly unit: Unit;
  readonly number: number;
  readonly operation: string | null;
  readonly onClose: () => void;
}) {
  const state = useQuery({ ...operationQuery(operation ?? ""), enabled: operation !== null }).data
    ?.operation.state;
  const failed = state === "failed" || state === "cancelled";
  const title = failed
    ? `${unit.name} did not switch to revision #${number}`
    : operation === null || state === "done"
      ? `${unit.name} is set to revision #${number}`
      : `Switching ${unit.name} to revision #${number}`;
  return (
    <Dialog open onClose={onClose} title={title} footer={<Button onClick={onClose}>Close</Button>}>
      <div className="flex flex-col gap-3 text-sm">
        {operation === null ? null : <OperationDetail operation={operation} />}
        {failed ? null : <p className="text-muted-foreground">{APPLIES}</p>}
      </div>
    </Dialog>
  );
}

function RevisionPicker({
  unit,
  revisions,
  current,
  target,
  disabled,
  onChange,
}: {
  readonly unit: Unit;
  readonly revisions: ReadonlyArray<Summary>;
  readonly current: Summary;
  readonly target: string | null;
  readonly disabled: boolean;
  readonly onChange: (revision: string) => void;
}) {
  const label = (revision: Summary) => {
    const notes = [
      ...(revision.id === revisions[0]?.id ? ["newest"] : []),
      ...(revision.id === current.id ? ["current"] : []),
    ];
    return `Revision #${revision.number}${notes.length === 0 ? "" : ` (${notes.join(", ")})`}`;
  };
  return (
    <Field
      label="Revision"
      hint={`${unit.name} is set to revision #${current.number}. Newest first; older ones are allowed.`}
    >
      {(id, describedBy) => (
        <Select
          id={id}
          aria-describedby={describedBy}
          className="w-full"
          value={target ?? ""}
          placeholder="No other revision"
          disabled={disabled}
          options={revisions.map((revision) => ({
            value: revision.id,
            label: label(revision),
            disabled: revision.id === current.id,
          }))}
          onValueChange={onChange}
        />
      )}
    </Field>
  );
}

/** A true/false is asked as a choice: what it shows is what is sent, `false` included. */
const askedAs = (variable: RecipeVariable): RecipeVariable =>
  variable.type === "boolean"
    ? { ...variable, type: "choice", options: ["true", "false"] }
    : variable;

/** Why it is asked, then what it is; its type only when nothing else is said. */
const hintOf = (ask: Asked) => {
  const said = [
    ...(ask.problem === null ? [] : [`Its value now is refused: ${ask.problem}.`]),
    ...(ask.optional ? ["Leave empty if the project sets it."] : []),
    ...(ask.variable.description === "" ? [] : [ask.variable.description]),
  ];
  return said.length === 0 ? recipeHintOf(ask.variable).type : said.join(" ");
};

function AskedValues({ asks, move }: { readonly asks: ReadonlyArray<Asked>; readonly move: Move }) {
  if (asks.length === 0) return null;
  return (
    <section aria-label="Values it needs" className="flex flex-col gap-3">
      <h3 className="text-sm font-medium">Values it needs</h3>
      {asks.map((ask) => {
        const key = ask.variable.key;
        return (
          <Field
            key={key}
            label={<span className="font-mono wrap-anywhere">{key}</span>}
            hint={hintOf(ask)}
            error={move.problemOf(ask)}
          >
            {(id, describedBy) => (
              <RecipeValueInput
                id={id}
                aria-describedby={describedBy}
                variable={askedAs(ask.variable)}
                invalid={move.blamed === key}
                value={move.valueOf(ask)}
                onChange={(value) => move.edit(key, value)}
              />
            )}
          </Field>
        );
      })}
    </section>
  );
}

/**
 * The move as asked, with the values its revision needs: the node saves both in one step, or
 * neither.
 */
const useMove = (unit: Unit, plan: MovePlan | null) => {
  const pinned = usePinned(unit);
  const [values, setValues] = useState<Readonly<Record<string, string>>>({});
  /** The number asked for, kept: once saved, the server is set to it and the list moves on. */
  const [sent, setSent] = useState<number | null>(null);
  const update = useUpdateUnit(unit);
  const asks = plan?.asks ?? [];
  const valueOf = (ask: Asked) => values[ask.variable.key] ?? startOf(ask);
  const blamed = refusedKey(
    update.error,
    asks.map((ask) => ask.variable.key),
  );
  return {
    valueOf,
    blamed,
    problemOf: (ask: Asked) => {
      if (blamed === ask.variable.key) return detailOf(update.error);
      const value = valueOf(ask);
      return value === "" ? null : (askedProblem(ask, value) ?? null);
    },
    edit: (key: string, value: string) => {
      setValues({ ...values, [key]: value });
      update.reset();
    },
    ready:
      plan !== null &&
      plan.blockers.length === 0 &&
      plan.unavailable === null &&
      asks.every((ask) => askedProblem(ask, valueOf(ask)) === undefined),
    send: (target: Summary) => {
      setSent(target.number);
      const sending = valuesOf(asks, values);
      update.mutate({
        revision: pinned.revision,
        recipeRevisionId: target.id,
        ...(Object.keys(sending).length === 0 ? {} : { values: sending }),
      });
    },
    reset: () => {
      setValues({});
      update.reset();
    },
    moved:
      update.data === undefined || sent === null
        ? null
        : { sent, operation: update.data.operationId },
    pending: update.isPending,
    failure: update.error,
  };
};

type Move = ReturnType<typeof useMove>;

function MovePreview({
  plan,
  before,
  after,
  move,
}: {
  readonly plan: MovePlan;
  readonly before: string;
  readonly after: string;
  readonly move: Move;
}) {
  const blockers = [...(plan.unavailable === null ? [] : [plan.unavailable]), ...plan.blockers];
  return (
    <>
      {blockers.length === 0 ? null : (
        <Callout tone="danger">
          <BulletList lines={blockers} />
        </Callout>
      )}
      <AskedValues asks={plan.asks} move={move} />
      <section aria-label="What changes" className="flex flex-col gap-2">
        <h3 className="text-sm font-medium">What changes</h3>
        {plan.changes.length === 0 ? null : <BulletList lines={plan.changes} />}
        <p className="text-sm text-muted-foreground">{APPLIES}</p>
      </section>
      <YamlChanges before={before} after={after} />
    </>
  );
}

/**
 * What the dialog reads: the revisions, the one chosen (the newest other by default), the server,
 * and what differs once all of them answered.
 */
const useSwitch = (unit: Unit) => {
  const { current, revisions } = useStanding(unit);
  const [chosen, setChosen] = useState<string | null>(null);
  const listed = dataOf(revisions) ?? [];
  const pinned = unit.config?.pinnedRecipeRevisionId ?? null;
  const target = listed.find(
    (revision) => revision.id === (chosen ?? listed.find((each) => each.id !== pinned)?.id),
  );
  const targetRead = remoteOf(
    useQuery({
      ...recipeRevisionQuery(unit.recipeId ?? "", target?.id ?? ""),
      enabled: target !== undefined,
    }),
    (data) => data,
  );
  const server = useMovingServer(unit);
  const failure = failureOf([
    current,
    revisions,
    server,
    ...(target === undefined ? [] : [targetRead]),
  ]);
  const preview =
    answered(current) && answered(targetRead) && answered(server)
      ? {
          plan: movePlanOf(current.data.yaml, targetRead.data.yaml, server.data),
          before: current.data.yaml,
          after: targetRead.data.yaml,
        }
      : null;
  const picked = answered(current) && answered(revisions);
  return {
    picker: picked ? { current: current.data, revisions: revisions.data } : null,
    target,
    choose: setChosen,
    preview,
    failure,
    loading: failure === null && preview === null && (target !== undefined || !picked),
  };
};

/**
 * Moves a server to another revision of its recipe: what differs, the values it needs, then one
 * request the node saves whole or refuses; nothing restarts.
 */
export function SwitchRevisionDialog({
  unit,
  onClose,
}: {
  readonly unit: Unit;
  readonly onClose: () => void;
}) {
  const { picker, target, choose, preview, failure, loading } = useSwitch(unit);
  const move = useMove(unit, preview?.plan ?? null);
  if (move.moved !== null) {
    return (
      <MovedDialog
        unit={unit}
        number={move.moved.sent}
        operation={move.moved.operation}
        onClose={onClose}
      />
    );
  }
  return (
    <Dialog
      open
      side="wide"
      onClose={onClose}
      dismissible={!move.pending}
      title={`Switch ${unit.name} to another revision`}
      footer={
        <>
          <DialogCancel disabled={move.pending} onClick={onClose} />
          <Button
            disabled={!move.ready}
            loading={move.pending}
            onClick={() => (target === undefined ? undefined : move.send(target))}
          >
            {target === undefined ? "Switch" : `Switch to #${target.number}`}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        {failure === null ? null : (
          <ProblemBanner
            title="Could not read what the switch needs"
            error={failure.error}
            onRetry={failure.retry}
          />
        )}
        {picker === null ? null : (
          <RevisionPicker
            unit={unit}
            {...picker}
            target={target?.id ?? null}
            disabled={move.pending}
            onChange={(revision) => {
              choose(revision);
              move.reset();
            }}
          />
        )}
        {preview === null ? null : <MovePreview {...preview} move={move} />}
        {loading ? (
          <div className="grid place-items-center p-6 text-muted-foreground">
            <Spinner />
          </div>
        ) : null}
        {move.blamed === null ? <ProblemBanner error={move.failure} /> : null}
      </div>
    </Dialog>
  );
}
