import { useQuery } from "@tanstack/react-query";
import { Building2, Check, ChevronDown, Plus } from "lucide-react";
import { useState, type ReactNode } from "react";

import { useCapability } from "../api/capabilities.ts";
import { orgsQuery, projectsQuery } from "../api/catalog.ts";
import { remoteOf, type RemoteData } from "../api/remote.ts";
import { lookOf } from "../projects/look.ts";
import { ProjectIcon } from "../projects/ProjectIcon.tsx";
import { BottomSheet } from "../ui/BottomSheet.tsx";
import { cn } from "../ui/cn.ts";
import { ProblemBanner } from "../ui/ProblemBanner.tsx";
import { ScrollArea } from "../ui/ScrollArea.tsx";
import { Link } from "./Link.tsx";
import { OrgMark } from "./OrgMark.tsx";
import { paths } from "./router.ts";
import { useShellDialog } from "./ShellDialogs.tsx";

const ROW =
  "flex min-h-13 w-full items-center gap-3 px-4 py-2 text-left focus-ring-inset active:bg-accent";

interface Place {
  readonly org: string;
  /** The project on screen, if any. */
  readonly project?: string | undefined;
}

function Section<T>({
  label,
  read,
  empty,
  children,
}: {
  readonly label: ReactNode;
  readonly read: RemoteData<ReadonlyArray<T>>;
  readonly empty: string;
  readonly children: (items: ReadonlyArray<T>) => ReactNode;
}) {
  return (
    <section aria-label={typeof label === "string" ? label : undefined}>
      <h3 className="px-4 pt-3 pb-1 text-xs font-medium text-muted-foreground">{label}</h3>
      {read.state === "failed" ? (
        <ProblemBanner className="mx-3 my-1" error={read.error} onRetry={read.retry} />
      ) : read.state === "loading" || read.state === "empty" ? (
        <p role="status" className="px-4 py-3 text-muted-foreground">
          {read.state === "loading" ? "Loading…" : empty}
        </p>
      ) : (
        <ul>{children(read.data)}</ul>
      )}
    </section>
  );
}

function Row({
  to,
  current,
  mark,
  label,
  close,
}: {
  readonly to: string;
  readonly current: boolean;
  readonly mark: ReactNode;
  readonly label: string;
  readonly close: () => void;
}) {
  return (
    <li>
      <Link
        to={to}
        aria-current={current ? "page" : undefined}
        onClick={(event) => {
          if (current) event.preventDefault();
          close();
        }}
        className={ROW}
      >
        {mark}
        <span className="min-w-0 flex-1 truncate">{label}</span>
        {current ? <Check aria-hidden className="size-4 shrink-0 text-brand" /> : null}
      </Link>
    </li>
  );
}

function Choices({ org, project, close }: Place & { readonly close: () => void }) {
  const orgs = remoteOf(useQuery(orgsQuery), (data) => data.organisations);
  const projects = remoteOf(useQuery(projectsQuery(org)), (data) => data.projects);
  const create = useCapability({ action: "org.create", targets: {} });
  const openDialog = useShellDialog();
  const name = orgs.state === "loaded" ? orgs.data.find((each) => each.id === org)?.name : null;
  return (
    <ScrollArea
      className="min-h-0 flex-1"
      viewportClassName="overscroll-contain phone-sheet-bottom"
    >
      <Section
        label={name ? `Projects in ${name}` : "Projects"}
        read={projects}
        empty="No projects yet"
      >
        {(items) =>
          items.map((each) => (
            <Row
              key={each.id}
              to={paths.project(org, each.id)}
              current={each.id === project}
              mark={<ProjectIcon look={lookOf(each)} className="size-8" />}
              label={each.name}
              close={close}
            />
          ))
        }
      </Section>
      <Section label="Organisations" read={orgs} empty="No organisation">
        {(items) =>
          items.map((each) => (
            <Row
              key={each.id}
              to={paths.home(each.id)}
              current={each.id === org && project === undefined}
              mark={<OrgMark id={each.id} name={each.name} />}
              label={each.name}
              close={close}
            />
          ))
        }
      </Section>
      <div className="mt-2 border-t pt-1">
        <Link to={paths.orgs} onClick={close} className={cn(ROW, "text-muted-foreground")}>
          <span className="grid size-8 shrink-0 place-items-center">
            <Building2 aria-hidden className="size-4.5" />
          </span>
          All organisations
        </Link>
        {create.allowed ? (
          <button
            type="button"
            className={cn(ROW, "text-muted-foreground")}
            onClick={() => {
              close();
              openDialog({ kind: "new-org" });
            }}
          >
            <span className="grid size-8 shrink-0 place-items-center">
              <Plus aria-hidden className="size-4.5" />
            </span>
            New organisation
          </button>
        ) : null}
      </div>
    </ScrollArea>
  );
}

/**
 * A phone header's title that switches workspace: another project of this organisation, or another
 * organisation, without going through Settings. `ServerSwitch` does the same for servers.
 */
export function WorkspaceSwitch({
  org,
  project,
  name,
  children,
}: Place & {
  /** What the title names, for the button's label. */
  readonly name: string;
  readonly children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        aria-haspopup="dialog"
        aria-label={`Switch workspace, ${name}`}
        className="touch-target flex max-w-full min-w-0 items-center gap-1 rounded-md focus-ring-inset active:bg-accent/50"
      >
        <span className="min-w-0 truncate">{children}</span>
        <ChevronDown className="size-4 shrink-0 text-foreground/85" aria-hidden />
      </button>
      <BottomSheet title="Switch workspace" open={open} onClose={() => setOpen(false)}>
        <Choices org={org} project={project} close={() => setOpen(false)} />
      </BottomSheet>
    </>
  );
}
