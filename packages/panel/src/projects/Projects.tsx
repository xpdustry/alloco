import { useQuery } from "@tanstack/react-query";
import { Folder } from "lucide-react";
import { useState } from "react";

import { useCapability } from "../api/capabilities.ts";
import { projectsQuery, unitsQuery } from "../api/catalog.ts";
import type { Schemas } from "../api/client.ts";
import { useLatestSamples } from "../api/events.ts";
import { dataOf, remoteOf } from "../api/remote.ts";
import { Link } from "../navigation/Link.tsx";
import { paths } from "../navigation/router.ts";
import { Card } from "../ui/Card.tsx";
import { EmptyState } from "../ui/EmptyState.tsx";
import { GatedButton } from "../ui/GatedButton.tsx";
import { Icon } from "../ui/Icons.tsx";
import { Loaded, Remote } from "../ui/Loaded.tsx";
import { Page } from "../ui/Page.tsx";
import { ServerCard, Totals } from "../units/ServerCard.tsx";
import { NewProjectDialog } from "./ProjectDialogs.tsx";

function ProjectGroup({
  org,
  project,
}: {
  readonly org: string;
  readonly project: Schemas["Project"];
}) {
  const units = useQuery(unitsQuery(project.id));
  const read = remoteOf(units, (data) => data.units);
  const samples = useLatestSamples();
  const list = dataOf(read);
  const running = list?.filter((unit) => unit.observedState === "running").length;
  return (
    <section className="flex min-w-0 flex-col gap-3" aria-label={project.name}>
      <div className="flex flex-wrap items-end justify-between gap-x-8 gap-y-3">
        <div className="flex min-h-7 min-w-0 items-center gap-2.5">
          <span className="flex size-7 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground [&_svg]:size-4">
            <Folder aria-hidden />
          </span>
          <Link
            to={paths.project(org, project.id)}
            className="min-w-0 font-medium wrap-anywhere hover:underline"
          >
            {project.name}
          </Link>
          {list === undefined ? null : (
            <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
              {running}/{list.length} running
            </span>
          )}
        </div>
        {list === undefined ? null : (
          <Totals units={list} samples={samples} className="w-full sm:w-80" />
        )}
      </div>
      <Remote
        data={read}
        retrying={units.isFetching}
        empty={<p className="text-sm text-muted-foreground">No servers yet</p>}
      >
        {(list) => (
          <div className="grid grid-cards gap-3">
            {list.map((unit) => (
              <ServerCard key={unit.id} org={org} unit={unit} />
            ))}
          </div>
        )}
      </Remote>
    </section>
  );
}

export function Projects({ org }: { readonly org: string }) {
  const projects = useQuery(projectsQuery(org));
  const create = useCapability({ action: "project.create", targets: { org } });
  const [creating, setCreating] = useState(false);
  return (
    <Page
      title="Projects"
      description="Projects group servers and volumes into an isolated private network."
      actions={
        <GatedButton gate={create} variant="default" onClick={() => setCreating(true)}>
          <Icon name="plus" />
          New project
        </GatedButton>
      }
    >
      <Loaded query={projects}>
        {({ projects: list }) =>
          list.length === 0 ? (
            <Card>
              <EmptyState icon="folder" title="No projects yet">
                Create a project to start your first server.
              </EmptyState>
            </Card>
          ) : (
            <div className="flex flex-col gap-8">
              {list.map((project) => (
                <ProjectGroup key={project.id} org={org} project={project} />
              ))}
            </div>
          )
        }
      </Loaded>
      {creating ? <NewProjectDialog org={org} onClose={() => setCreating(false)} /> : null}
    </Page>
  );
}
