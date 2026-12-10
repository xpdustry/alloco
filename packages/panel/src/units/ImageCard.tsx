import { useQuery } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";

import { buildsQuery, useCreateBuild } from "../api/builds.ts";
import { useCapability } from "../api/capabilities.ts";
import { useRedeploy } from "../api/catalog.ts";
import type { Schemas } from "../api/client.ts";
import { recipeQuery } from "../api/orgAdmin.ts";
import { Link } from "../navigation/Link.tsx";
import { paths } from "../navigation/router.ts";
import { OperationDetail } from "../operations/OperationDetail.tsx";
import { announce } from "../ui/Announcer.tsx";
import { Badge } from "../ui/Badge.tsx";
import { Button } from "../ui/Button.tsx";
import { Card, CardBody, CardHeader } from "../ui/Card.tsx";
import { CopyButton } from "../ui/CopyButton.tsx";
import { Dialog } from "../ui/Dialog.tsx";
import { GatedButton } from "../ui/GatedButton.tsx";
import { Icon } from "../ui/Icons.tsx";
import { ProblemBanner } from "../ui/ProblemBanner.tsx";
import { Tooltip } from "../ui/Tooltip.tsx";
import { RecipeRunDialog } from "./Maintenance.tsx";

type Unit = Schemas["Unit"];
type Process = Schemas["UnitProcess"];
type Build = Schemas["Build"];

const shortDigest = (digest: string) => {
  const at = digest.lastIndexOf("@");
  const bare = at === -1 ? digest : digest.slice(at + 1);
  const [algorithm, hash = bare] = bare.split(":");
  return hash.length > 16 ? `${algorithm}:${hash.slice(0, 12)}…${hash.slice(-4)}` : bare;
};

function Row({ label, children }: { readonly label: string; readonly children: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-0.5">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="flex min-w-0 items-center gap-1 text-sm">{children}</dd>
    </div>
  );
}

function Mono({ text, shown = text }: { readonly text: string; readonly shown?: string }) {
  return (
    <Tooltip content={text} className="min-w-0">
      <span className="truncate font-mono text-xs">{shown}</span>
    </Tooltip>
  );
}

/** A pinned image digest as its short bare hash, with the full digest on hover and copy. */
export function PinnedDigest({ digest }: { readonly digest: string }) {
  return (
    <Row label="Pinned digest">
      <Mono text={digest} shown={shortDigest(digest)} />
      <CopyButton text={digest} what="Image digest" />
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

function Rebuild({ unit, build }: { readonly unit: Unit; readonly build: Build }) {
  const gate = useCapability({ action: "build.create", targets: { project: unit.projectId } });
  const create = useCreateBuild(unit.projectId);
  return (
    <GatedButton
      gate={gate}
      size="sm"
      loading={create.isPending}
      onClick={() =>
        create.mutate({
          repository: build.repository,
          ref: build.ref,
          context: build.context,
          dockerfile: build.dockerfile,
          ...(build.integrationId === null ? {} : { integrationId: build.integrationId }),
        })
      }
    >
      <Icon name="refresh" />
      Rebuild
    </GatedButton>
  );
}

function Update({ unit }: { readonly unit: Unit }) {
  const gate = useCapability({ action: "power.update", targets: { unit: unit.id } });
  const [asking, setAsking] = useState(false);
  return (
    <>
      <GatedButton gate={gate} size="sm" onClick={() => setAsking(true)}>
        <Icon name="refresh" />
        Update
      </GatedButton>
      {asking ? (
        <RecipeRunDialog unit={unit} verb="update" onClose={() => setAsking(false)} />
      ) : null}
    </>
  );
}

function RedeployDialog({ unit, onClose }: { readonly unit: Unit; readonly onClose: () => void }) {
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
      <GatedButton gate={gate} size="sm" variant="outline" onClick={() => setAsking(true)}>
        <Icon name="refresh" />
        Redeploy
      </GatedButton>
      {asking ? <RedeployDialog unit={unit} onClose={() => setAsking(false)} /> : null}
    </>
  );
}

function ImageAction({
  org,
  unit,
  build,
}: {
  readonly org: string;
  readonly unit: Unit;
  readonly build: Build | undefined;
}) {
  if (unit.kind === "game") return <Update unit={unit} />;
  if (build !== undefined) return <Rebuild unit={unit} build={build} />;
  return (
    <span className="flex flex-wrap items-center gap-2">
      {unit.config?.process?.buildId == null ? <Redeploy unit={unit} /> : null}
      <Button
        size="sm"
        variant="ghost"
        nativeButton={false}
        render={<Link to={paths.server(org, unit.id, "settings")} />}
      >
        Change image
      </Button>
    </span>
  );
}

function BuildRows({ build }: { readonly build: Build }) {
  return (
    <>
      <Row label="Source">
        <Mono text={`${build.repository}@${build.ref}`} />
      </Row>
      {build.commit === null ? null : (
        <Row label="Commit">
          <Mono text={build.commit} shown={build.commit.slice(0, 7)} />
        </Row>
      )}
    </>
  );
}

/** What the server runs: its pinned image or build, the recipe it comes from, and how to refresh it. */
export function ImageCard({ org, unit }: { readonly org: string; readonly unit: Unit }) {
  const process = unit.config?.process ?? null;
  if (process === null) return null;
  return <Image org={org} unit={unit} process={process} />;
}

function Image({
  org,
  unit,
  process,
}: {
  readonly org: string;
  readonly unit: Unit;
  readonly process: Process;
}) {
  const build = useBuild(unit, process);
  const staged = unit.config?.pendingRestartReasons.includes("image") === true;
  return (
    <Card>
      <CardHeader
        stack
        title={
          <>
            Image
            {staged ? (
              <Badge tone="info" className="whitespace-nowrap">
                New image staged
              </Badge>
            ) : null}
          </>
        }
        actions={<ImageAction org={org} unit={unit} build={build} />}
      />
      <CardBody>
        <dl className="grid gap-4 sm:grid-cols-2">
          {build === undefined ? (
            <Row label="Source">
              <Mono text={process.image} />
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
      </CardBody>
    </Card>
  );
}
