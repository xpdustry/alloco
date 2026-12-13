import { useQuery } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";

import { buildsQuery } from "../api/builds.ts";
import { useCapability } from "../api/capabilities.ts";
import { useRedeploy } from "../api/catalog.ts";
import type { Schemas } from "../api/client.ts";
import { recipeQuery } from "../api/orgAdmin.ts";
import { Link } from "../navigation/Link.tsx";
import { paths } from "../navigation/router.ts";
import { OperationDetail } from "../operations/OperationDetail.tsx";
import { argsCount } from "../projects/buildView.ts";
import { RebuildButton } from "../projects/RebuildButton.tsx";
import { announce } from "../ui/Announcer.tsx";
import { Badge } from "../ui/Badge.tsx";
import { Button } from "../ui/Button.tsx";
import { Card, CardBody } from "../ui/Card.tsx";
import { CopyableValue } from "../ui/CopyButton.tsx";
import { Dialog } from "../ui/Dialog.tsx";
import { GatedButton } from "../ui/GatedButton.tsx";
import { Icon } from "../ui/Icons.tsx";
import { ProblemBanner } from "../ui/ProblemBanner.tsx";
import { RecipeRunDialog } from "./Maintenance.tsx";

type Unit = Schemas["Unit"];
type Process = Schemas["UnitProcess"];
type Build = Schemas["Build"];

export const shortDigest = (digest: string, prefix = 12) => {
  const at = digest.lastIndexOf("@");
  const bare = at === -1 ? digest : digest.slice(at + 1);
  const [algorithm, hash = bare] = bare.split(":");
  return hash.length > prefix + 4
    ? `${algorithm}:${hash.slice(0, prefix)}…${hash.slice(-4)}`
    : bare;
};

function Row({ label, children }: { readonly label: string; readonly children: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-0.5 @max-sm/image:flex-row @max-sm/image:items-center @max-sm/image:gap-2">
      <dt className="text-xs text-muted-foreground @max-sm/image:w-19 @max-sm/image:shrink-0">
        {label}
      </dt>
      <dd className="flex min-w-0 items-center gap-1 text-sm">{children}</dd>
    </div>
  );
}

/** A pinned image digest as its short bare hash, with the full digest on hover and copy. */
function PinnedDigest({ digest }: { readonly digest: string }) {
  return (
    <Row label="Pinned digest">
      <CopyableValue text={digest} shown={shortDigest(digest)} what="Image digest" truncate />
    </Row>
  );
}

function RecipeLink({ recipe }: { readonly recipe: string }) {
  const read = useQuery({ ...recipeQuery(recipe), retry: false });
  return (
    <Link to={paths.recipe(recipe)} className="truncate underline-offset-4 hover:underline">
      {read.data?.recipe.name ?? "Open recipe"}
    </Link>
  );
}

/** The build a server runs, when its project's builds can be read. */
const useBuild = (unit: Unit, process: Process): Build | undefined => {
  const list = useCapability({ action: "build.list", targets: { project: unit.projectId } });
  const builds = useQuery({
    ...buildsQuery(unit.projectId),
    enabled: process.buildId !== null && list.allowed,
  });
  return builds.data?.builds.find((build) => build.id === process.buildId);
};

function Update({ unit }: { readonly unit: Unit }) {
  const gate = useCapability({ action: "power.update", targets: { unit: unit.id } });
  const [asking, setAsking] = useState(false);
  return (
    <>
      <GatedButton
        gate={gate}
        size="sm"
        className="max-sm:h-11 max-sm:w-full max-sm:px-1 pointer-coarse:h-11"
        onClick={() => setAsking(true)}
      >
        <Icon name="refresh" />
        Update
      </GatedButton>
      {asking ? (
        <RecipeRunDialog unit={unit} verb="update" onClose={() => setAsking(false)} />
      ) : null}
    </>
  );
}

export function RedeployDialog({
  unit,
  onClose,
}: {
  readonly unit: Unit;
  readonly onClose: () => void;
}) {
  const redeploy = useRedeploy(unit.id);
  const running = unit.observedState === "running";
  const image = unit.config?.process?.image ?? "its image";
  const answer = redeploy.data;
  const current = answer !== undefined && answer.operationId === null;
  const ask = (force: boolean) =>
    redeploy.mutate(force, {
      onSuccess: (result) => {
        if (result?.operationId === null) announce(`${unit.name} is up to date`);
      },
    });
  if (answer !== undefined && answer.operationId !== null) {
    return (
      <Dialog
        open
        onClose={onClose}
        title={`Redeploying ${unit.name}`}
        footer={<Button onClick={onClose}>Close</Button>}
      >
        <OperationDetail operation={answer.operationId} />
      </Dialog>
    );
  }
  return (
    <Dialog
      open
      onClose={onClose}
      dismissible={!redeploy.isPending}
      title={current ? `${unit.name} is up to date` : `Redeploy ${unit.name}?`}
      footer={
        <>
          <Button
            variant={current && !running ? "outline" : "ghost"}
            disabled={redeploy.isPending}
            onClick={onClose}
          >
            {current ? "Close" : "Cancel"}
          </Button>
          {current && !running ? null : (
            <Button
              variant={current ? "destructive" : "default"}
              loading={redeploy.isPending}
              onClick={() => ask(current)}
            >
              {current ? "Restart anyway" : "Redeploy"}
            </Button>
          )}
        </>
      }
    >
      <div role="status" className="flex flex-col gap-3 text-sm">
        {current ? (
          <>
            <p>
              The registry still names the pinned digest{" "}
              <span className="font-mono text-xs">{shortDigest(answer.imageDigest)}</span>.
            </p>
            {running ? (
              <p className="text-muted-foreground">
                Restart anyway pulls it again and restarts {unit.name}.
              </p>
            ) : null}
          </>
        ) : (
          <>
            <p>
              alloco asks the registry for <span className="font-mono text-xs">{image}</span> again.
            </p>
            <p className="text-muted-foreground">
              {running
                ? `If its digest moved, ${unit.name} restarts on the new image.`
                : `If its digest moved, ${unit.name} runs the new image at its next start.`}
            </p>
          </>
        )}
        <ProblemBanner error={redeploy.error} />
      </div>
    </Dialog>
  );
}

/** Re-resolves a registry tag, then follows the restart it leads to or says the pin is current. */
function Redeploy({ unit }: { readonly unit: Unit }) {
  const gate = useCapability({ action: "power.redeploy", targets: { unit: unit.id } });
  const [asking, setAsking] = useState(false);
  return (
    <>
      <GatedButton
        gate={gate}
        size="sm"
        variant="outline"
        className="max-sm:h-11 max-sm:w-full max-sm:px-1 pointer-coarse:h-11"
        onClick={() => setAsking(true)}
      >
        <Icon name="refresh" />
        Redeploy
      </GatedButton>
      {asking ? <RedeployDialog unit={unit} onClose={() => setAsking(false)} /> : null}
    </>
  );
}

export const imageActionKind = (unit: Unit): "update" | "redeploy" | null => {
  const process = unit.config?.process;
  if (process == null) return null;
  if (unit.kind === "game" && unit.recipeId !== null) return "update";
  return process.buildId === null ? "redeploy" : null;
};

export function ImageAction({ unit }: { readonly unit: Unit }) {
  const kind = imageActionKind(unit);
  if (kind === "update") return <Update unit={unit} />;
  if (kind === "redeploy") return <Redeploy unit={unit} />;
  return null;
}

function BuildRows({ build }: { readonly build: Build }) {
  return (
    <>
      <Row label="Source">
        <CopyableValue
          text={`${build.repository}@${build.ref}`}
          what="Repository and ref"
          truncate
        />
      </Row>
      {build.commit === null ? null : (
        <Row label="Commit">
          <CopyableValue
            text={build.commit}
            shown={build.commit.slice(0, 7)}
            what="Commit"
            truncate
          />
        </Row>
      )}
      {Object.keys(build.args).length === 0 ? null : (
        <Row label="Arguments">
          <span className="tabular-nums">{argsCount(build.args)}</span>
        </Row>
      )}
    </>
  );
}

/** What the server runs: its pinned image or build, the recipe it comes from, and how to refresh it. */
export function ImageCard({
  org,
  unit,
  flat = false,
}: {
  readonly org: string;
  readonly unit: Unit;
  readonly flat?: boolean;
}) {
  const process = unit.config?.process ?? null;
  if (process === null) return null;
  return <Image org={org} unit={unit} process={process} flat={flat} />;
}

function Image({
  org,
  unit,
  process,
  flat,
}: {
  readonly org: string;
  readonly unit: Unit;
  readonly process: Process;
  readonly flat: boolean;
}) {
  const build = useBuild(unit, process);
  const staged = unit.config?.pendingRestartReasons.includes("image") === true;
  const header = (
    <div
      className={
        flat
          ? "flex min-h-11 flex-wrap items-center justify-between gap-1 px-4 pt-2 pb-1"
          : "flex min-h-11 flex-wrap items-center justify-between gap-1 border-b px-3 py-1"
      }
    >
      <h2 className="flex items-center gap-2 text-sm font-medium">
        Image
        {staged ? (
          <Badge tone="info" className="whitespace-nowrap">
            New image staged
          </Badge>
        ) : null}
      </h2>
      {unit.kind === "game" && unit.recipeId !== null ? null : build !== undefined ? (
        <RebuildButton org={org} build={build} linked />
      ) : (
        <Link
          to={paths.server(org, unit.id, "settings")}
          className="flex min-h-8 items-center rounded-sm text-xs font-medium text-muted-foreground focus-ring hover:text-foreground"
        >
          Change image
        </Link>
      )}
    </div>
  );
  const details = (
    <dl className="grid gap-x-3 gap-y-1 @sm/image:grid-cols-2 @sm/image:gap-y-2">
      {build === undefined ? (
        <Row label="Source">
          <CopyableValue text={process.image} what="Image" truncate />
        </Row>
      ) : (
        <BuildRows build={build} />
      )}
      <PinnedDigest digest={process.imageDigest} />
      {unit.recipeId === null ? null : (
        <Row label="Recipe">
          <RecipeLink recipe={unit.recipeId} />
        </Row>
      )}
      {process.buildId === null ? null : (
        <Row label="Build">
          <Link
            to={paths.project(org, unit.projectId, "builds")}
            className="min-w-0 truncate font-mono text-xs underline-offset-4 hover:underline"
          >
            {process.buildId}
          </Link>
        </Row>
      )}
    </dl>
  );
  if (flat) {
    return (
      <section aria-label="Image" className="min-w-0">
        {header}
        <div className="@container/image px-4 pt-1 pb-4">{details}</div>
      </section>
    );
  }
  return (
    <Card className="min-w-0">
      {header}
      <CardBody className="@container/image px-3 py-2">{details}</CardBody>
    </Card>
  );
}
