import { useQuery } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";

import { buildQuery } from "../api/builds.ts";
import { useCapability } from "../api/capabilities.ts";
import { useRedeploy } from "../api/catalog.ts";
import type { Schemas } from "../api/client.ts";
import { recipeQuery } from "../api/orgAdmin.ts";
import { dataOf } from "../api/remote.ts";
import { Link } from "../navigation/Link.tsx";
import { paths } from "../navigation/router.ts";
import { OperationDetail } from "../operations/OperationDetail.tsx";
import { argsCount } from "../projects/buildView.ts";
import { RebuildButton } from "../projects/RebuildButton.tsx";
import { announce } from "../ui/Announcer.tsx";
import { Button } from "../ui/Button.tsx";
import { Card, CardBody, HeaderBar } from "../ui/Card.tsx";
import { CopyableValue } from "../ui/CopyButton.tsx";
import { Dialog } from "../ui/Dialog.tsx";
import { GatedButton } from "../ui/GatedButton.tsx";
import { Icon } from "../ui/Icons.tsx";
import { ProblemBanner } from "../ui/ProblemBanner.tsx";
import { RecipeRunDialog } from "./Maintenance.tsx";
import { SwitchRevisionDialog, useCanSwitch, useStanding } from "./SwitchRevision.tsx";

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
      <dt className="text-xs text-muted-foreground @max-sm/image:w-21 @max-sm/image:shrink-0">
        {label}
      </dt>
      <dd className="flex min-h-6 min-w-0 items-center gap-1 text-sm pointer-coarse:min-h-11">
        {children}
      </dd>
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
    <Link
      to={paths.recipe(recipe)}
      className="touch-pad truncate rounded-sm underline-offset-4 focus-ring hover:underline pointer-coarse:min-w-11"
    >
      {read.data?.recipe.name ?? "Open recipe"}
    </Link>
  );
}

/** The revision the server is set to and, quietly, that a newer one exists. */
function RecipeRevision({ unit }: { readonly unit: Unit }) {
  const { current, revisions } = useStanding(unit);
  const number = dataOf(current)?.number;
  const newest = dataOf(revisions)?.[0];
  if (number === undefined) return null;
  return (
    <span className="flex shrink-0 items-baseline gap-2 text-muted-foreground tabular-nums">
      <span>#{number}</span>
      {newest !== undefined && newest.number > number ? (
        <span className="text-xs">#{newest.number} is out</span>
      ) : null}
    </span>
  );
}

function SwitchRevision({ unit }: { readonly unit: Unit }) {
  const allowed = useCanSwitch(unit);
  const [asking, setAsking] = useState(false);
  if (!allowed) return null;
  return (
    <>
      <Button
        variant="ghost"
        size="toolbar"
        data-compact-control="toolbar"
        className="text-xs text-muted-foreground"
        onClick={() => setAsking(true)}
      >
        Switch revision
      </Button>
      {asking ? <SwitchRevisionDialog unit={unit} onClose={() => setAsking(false)} /> : null}
    </>
  );
}

/** The build a server runs, when its project's builds can be read. */
const useBuild = (unit: Unit, process: Process): Build | undefined => {
  const list = useCapability({ action: "build.list", targets: { project: unit.projectId } });
  const build = useQuery({
    ...buildQuery(process.buildId ?? ""),
    enabled: process.buildId !== null && list.allowed,
  });
  // A read cached before the right was taken away stays in the cache: show it no longer.
  return list.allowed ? build.data?.build : undefined;
};

function Update({ unit }: { readonly unit: Unit }) {
  const gate = useCapability({ action: "power.update", targets: { unit: unit.id } });
  const [asking, setAsking] = useState(false);
  return (
    <>
      <GatedButton gate={gate} size="toolbar" onClick={() => setAsking(true)}>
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
      <GatedButton gate={gate} size="toolbar" variant="outline" onClick={() => setAsking(true)}>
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
  if (unit.recipeId !== null) return "update";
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
  const heading = (
    <>
      <h2 className="text-sm font-medium">{staged ? "Next image" : "Image"}</h2>
      {unit.recipeId !== null ? (
        unit.config?.pinnedRecipeRevisionId == null ? null : (
          <SwitchRevision unit={unit} />
        )
      ) : build !== undefined ? (
        <RebuildButton org={org} build={build} linked />
      ) : (
        <Link
          to={paths.server(org, unit.id, "settings")}
          data-compact-control="toolbar"
          className="flex h-8 items-center rounded-sm text-xs font-medium text-muted-foreground focus-ring hover:text-foreground"
        >
          Change image
        </Link>
      )}
    </>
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
          <RecipeRevision unit={unit} />
        </Row>
      )}
      {process.buildId === null ? null : (
        <Row label="Build">
          <Link
            to={paths.project(org, unit.projectId, "builds")}
            className="min-w-0 truncate rounded-sm font-mono text-xs underline-offset-4 focus-ring hover:underline"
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
        <div className="flex min-h-11 flex-wrap items-center justify-between gap-1 px-4">
          {heading}
        </div>
        <div className="@container/image px-4 pt-1 pb-4">{details}</div>
      </section>
    );
  }
  return (
    <Card className="min-w-0">
      <HeaderBar className="flex-wrap justify-between gap-1">{heading}</HeaderBar>
      <CardBody className="@container/image px-3 py-2">{details}</CardBody>
    </Card>
  );
}
