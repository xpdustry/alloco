import { Bytes } from "@alloco/contract/pure";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { buildsQuery, isActive, isDeployable, useCancelBuild } from "../api/builds.ts";
import { useCapability, type Capability } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import { dataOf, remoteOf } from "../api/remote.ts";
import { navigate, paths } from "../navigation/router.ts";
import { allOf } from "../org/gates.ts";
import { Badge } from "../ui/Badge.tsx";
import { Button } from "../ui/Button.tsx";
import { Card, CardHeader } from "../ui/Card.tsx";
import { Table, Td, Tr } from "../ui/DataTable.tsx";
import { EmptyState } from "../ui/EmptyState.tsx";
import { GatedButton } from "../ui/GatedButton.tsx";
import { Icon } from "../ui/Icons.tsx";
import { Remote } from "../ui/Loaded.tsx";
import { formatDuration, Time, useNow } from "../ui/Time.tsx";
import { Tooltip } from "../ui/Tooltip.tsx";
import { BuildLogSheet } from "./BuildLogSheet.tsx";
import { BUILD_STATES, dockerfileLabel, repoLabel, shortCommit } from "./buildView.ts";
import { NewBuildDialog } from "./NewBuildDialog.tsx";
import { draftFromBuild } from "./newServerDraft.ts";
import { RebuildButton } from "./RebuildButton.tsx";

type Build = Schemas["Build"];

const COLUMNS = [
  "Status",
  "Source",
  "Commit",
  "Image",
  "Started",
  { label: "Actions", hidden: true, end: true },
] as const;

function Took({ build }: { readonly build: Build }) {
  const now = useNow();
  const until = build.finishedAt === null ? now : Date.parse(build.finishedAt);
  return (
    <span className="text-xs text-muted-foreground tabular-nums">
      {build.finishedAt === null ? "running for " : "took "}
      {formatDuration(build.createdAt, until)}
    </span>
  );
}

function BuildRow({
  org,
  build,
  createServer,
  onLog,
  onCancel,
}: {
  readonly org: string;
  readonly build: Build;
  readonly createServer: Capability;
  readonly onLog: () => void;
  readonly onCancel: () => void;
}) {
  const state = BUILD_STATES[build.state];
  const cancel = useCapability(
    isActive(build.state)
      ? { action: "build.cancel", targets: { project: build.projectId, resource: build.id } }
      : null,
  );
  return (
    <Tr>
      <Td>
        <Badge tone={state.tone}>{state.label}</Badge>
      </Td>
      <Td className="max-w-80 min-w-48">
        <div className="truncate font-medium">{repoLabel(build.repository)}</div>
        <div className="truncate font-mono text-xs text-muted-foreground">
          {build.ref}, {dockerfileLabel(build)}
        </div>
      </Td>
      <Td>
        {build.commit === null ? (
          <span className="text-muted-foreground">Pending</span>
        ) : (
          <Tooltip content={<span className="font-mono">{build.commit}</span>}>
            <span className="font-mono text-xs">{shortCommit(build.commit)}</span>
          </Tooltip>
        )}
      </Td>
      <Td className="whitespace-nowrap">
        {build.imageBytes === null ? (
          <span className="text-muted-foreground">None</span>
        ) : (
          <span className="tabular-nums">
            {Bytes.format(build.imageBytes)}
            {build.imageAvailable ? null : (
              <span className="text-xs text-muted-foreground"> (pruned)</span>
            )}
          </span>
        )}
      </Td>
      <Td className="whitespace-nowrap">
        <div className="flex flex-col">
          <Time at={build.createdAt} className="text-sm" />
          <Took build={build} />
        </div>
      </Td>
      <Td>
        <div className="flex items-center justify-end gap-1.5">
          <Button size="sm" variant="ghost" onClick={onLog}>
            <Icon name="terminal" />
            View log
          </Button>
          {isActive(build.state) ? (
            <GatedButton gate={cancel} size="sm" variant="destructive" onClick={onCancel}>
              <Icon name="stop" />
              Cancel
            </GatedButton>
          ) : (
            <RebuildButton org={org} build={build} variant="ghost" />
          )}
          {isDeployable(build) ? (
            <GatedButton
              gate={createServer}
              size="sm"
              onClick={() => {
                draftFromBuild(build);
                navigate(paths.newServer(org, build.projectId));
              }}
            >
              <Icon name="server" />
              New server
            </GatedButton>
          ) : null}
        </div>
      </Td>
    </Tr>
  );
}

function BuildTable({
  org,
  builds,
  createServer,
  onLog,
  onCancel,
}: {
  readonly org: string;
  readonly builds: ReadonlyArray<Build>;
  readonly createServer: Capability;
  readonly onLog: (build: string) => void;
  readonly onCancel: (build: string) => void;
}) {
  return (
    <Table columns={COLUMNS}>
      {builds.map((build) => (
        <BuildRow
          key={build.id}
          org={org}
          build={build}
          createServer={createServer}
          onLog={() => onLog(build.id)}
          onCancel={() => onCancel(build.id)}
        />
      ))}
    </Table>
  );
}

export function BuildsTab({ org, project }: { readonly org: string; readonly project: string }) {
  const builds = useQuery(buildsQuery(project));
  const create = useCapability({ action: "build.create", targets: { project } });
  // A build's image is not a recipe: deploying it also needs `unit.custom`.
  const createServer = allOf([
    useCapability({ action: "unit.create", targets: { project } }),
    useCapability({ action: "unit.custom", targets: { project } }),
  ]);
  const cancel = useCancelBuild(project);
  const [creating, setCreating] = useState(false);
  const [viewing, setViewing] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const read = remoteOf(builds, (data) => data.builds);
  const list = dataOf(read);
  const shown = list?.find((build) => build.id === viewing);
  return (
    <Card>
      <CardHeader
        title="Builds"
        count={list?.length}
        description="Container images built from Git repositories. Deploy a finished build when creating or updating a server."
        actions={
          <GatedButton gate={create} size="sm" onClick={() => setCreating(true)}>
            <Icon name="plus" />
            New build
          </GatedButton>
        }
      />
      <Remote
        data={read}
        retrying={builds.isFetching}
        className="m-4"
        empty={
          <EmptyState icon="archive" title="No builds yet" className="py-10">
            Build an image from a Dockerfile, then deploy it as a server.
          </EmptyState>
        }
      >
        {(list) => (
          <BuildTable
            org={org}
            builds={list}
            createServer={createServer}
            onLog={(id) => {
              setViewing(id);
              setOpen(true);
            }}
            onCancel={(id) => cancel.mutate(id)}
          />
        )}
      </Remote>
      {shown === undefined ? null : (
        <BuildLogSheet
          org={org}
          build={shown}
          open={open}
          onOpenChange={setOpen}
          cancelling={cancel.isPending}
          onCancel={() => cancel.mutate(shown.id)}
        />
      )}
      {creating ? (
        <NewBuildDialog org={org} project={project} onClose={() => setCreating(false)} />
      ) : null}
    </Card>
  );
}
