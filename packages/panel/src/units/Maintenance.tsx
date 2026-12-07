import { Bytes } from "@alloco/contract/pure";
import { useQuery } from "@tanstack/react-query";
import { Wrench } from "lucide-react";
import { useState } from "react";

import { useCapability } from "../api/capabilities.ts";
import {
  useOrgUsageIfReadable,
  useDeleteUnit,
  useRecipeRun,
  type RecipeVerb,
} from "../api/catalog.ts";
import { isApprovalPending, type Schemas } from "../api/client.ts";
import { answered, remoteOf } from "../api/remote.ts";
import { volumesQuery } from "../api/storage.ts";
import { navigate, paths } from "../navigation/router.ts";
import { OperationDetail } from "../operations/OperationDetail.tsx";
import { BudgetPreview } from "../org/BudgetPreview.tsx";
import { Button } from "../ui/Button.tsx";
import { Card, CardBody, CardHeader } from "../ui/Card.tsx";
import { ConfirmDialog } from "../ui/ConfirmDialog.tsx";
import { Dialog } from "../ui/Dialog.tsx";
import { GatedButton } from "../ui/GatedButton.tsx";
import { Icon } from "../ui/Icons.tsx";
import { Remote } from "../ui/Loaded.tsx";
import { ProblemBanner } from "../ui/ProblemBanner.tsx";
import { deleteWords, recipeRunWords } from "./consequences.ts";

type Unit = Schemas["Unit"];

function Sentences({ lines }: { readonly lines: ReadonlyArray<string> }) {
  return (
    <ul className="flex list-disc flex-col gap-1.5 pl-4 text-left text-sm text-foreground">
      {lines.map((line) => (
        <li key={line} className="wrap-anywhere">
          {line}
        </li>
      ))}
    </ul>
  );
}

const RECIPE_RUNS: Readonly<
  Record<RecipeVerb, { readonly title: string; readonly label: string; readonly started: string }>
> = {
  install: { title: "Install", label: "Install", started: "Installing" },
  update: { title: "Update", label: "Update", started: "Updating" },
  reinstall: { title: "Reinstall", label: "Reinstall", started: "Reinstalling" },
};

export function RecipeRunDialog({
  unit,
  verb,
  onClose,
}: {
  readonly unit: Unit;
  readonly verb: RecipeVerb;
  readonly onClose: () => void;
}) {
  const run = useRecipeRun(unit.id, verb);
  const query = useQuery(volumesQuery(unit.projectId));
  const volumes = remoteOf(query, (data) => data.volumes);
  const words = RECIPE_RUNS[verb];
  const accepted = run.data;
  return (
    <Dialog
      open
      onClose={onClose}
      dismissible={!run.isPending}
      title={
        accepted === undefined ? `${words.title} ${unit.name}?` : `${words.started} ${unit.name}`
      }
      footer={
        accepted === undefined ? (
          <>
            <Button variant="ghost" disabled={run.isPending} onClick={onClose}>
              Cancel
            </Button>
            <Button
              variant="destructive"
              disabled={!answered(volumes)}
              loading={run.isPending}
              onClick={() => run.mutate()}
            >
              {words.label}
            </Button>
          </>
        ) : (
          <Button onClick={onClose}>Close</Button>
        )
      }
    >
      {accepted === undefined ? (
        <div className="flex flex-col gap-4">
          <Remote data={volumes} retrying={query.isFetching}>
            {(list) => <Sentences lines={recipeRunWords(verb, unit, list)} />}
          </Remote>
          <ProblemBanner error={run.error} />
        </div>
      ) : isApprovalPending(accepted) ? (
        <p className="text-sm text-muted-foreground">Waiting for the token owner’s approval.</p>
      ) : (
        <OperationDetail operation={accepted.operationId} />
      )}
    </Dialog>
  );
}

const useFreed = (org: string, unit: Unit) => {
  const { usage } = useOrgUsageIfReadable(org);
  const held = usage?.holds.find((hold) => hold.unitId === unit.id);
  return held === undefined
    ? null
    : { cpuMillis: -held.cpuMillis, memoryBytes: -held.memoryMiB * Bytes.MiB, diskBytes: 0 };
};

export function DeleteServerDialog({
  org,
  unit,
  onClose,
}: {
  readonly org: string;
  readonly unit: Unit;
  readonly onClose: () => void;
}) {
  const remove = useDeleteUnit(unit.id, () => navigate(paths.project(org, unit.projectId)));
  const freed = useFreed(org, unit);
  return (
    <ConfirmDialog
      title={`Delete ${unit.name}?`}
      confirmLabel="Delete server"
      pending={remove.isPending}
      error={remove.error}
      onClose={onClose}
      onConfirm={() =>
        remove.mutate(undefined, {
          onSuccess: (answer) => {
            if (isApprovalPending(answer)) onClose();
          },
        })
      }
    >
      <Sentences lines={deleteWords(unit)} />
      {freed === null ? null : <BudgetPreview org={org} delta={freed} className="mt-1" />}
      <p>Deletion is permanent.</p>
    </ConfirmDialog>
  );
}

type Asking = RecipeVerb | "delete" | null;

export function Maintenance({ org, unit }: { readonly org: string; readonly unit: Unit }) {
  const update = useCapability({ action: "power.update", targets: { unit: unit.id } });
  const remove = useCapability({ action: "unit.delete", targets: { unit: unit.id } });
  const [asking, setAsking] = useState<Asking>(null);
  const close = () => setAsking(null);
  return (
    <Card>
      <CardHeader
        title={
          <>
            <Wrench aria-hidden className="size-4 shrink-0 text-muted-foreground" />
            Maintenance
          </>
        }
        description=""
      />
      <CardBody className="flex flex-wrap gap-2">
        {unit.kind === "game" ? (
          <>
            <GatedButton gate={update} size="sm" onClick={() => setAsking("update")}>
              <Icon name="refresh" />
              Update
            </GatedButton>
            <GatedButton gate={update} size="sm" onClick={() => setAsking("reinstall")}>
              <Icon name="restart" />
              Reinstall
            </GatedButton>
          </>
        ) : null}
        <GatedButton
          gate={remove}
          size="sm"
          variant="destructive"
          onClick={() => setAsking("delete")}
        >
          <Icon name="trash" />
          Delete server
        </GatedButton>
      </CardBody>
      {asking !== null && asking !== "delete" ? (
        <RecipeRunDialog unit={unit} verb={asking} onClose={close} />
      ) : null}
      {asking === "delete" ? <DeleteServerDialog org={org} unit={unit} onClose={close} /> : null}
    </Card>
  );
}
