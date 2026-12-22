import { createContext, useContext, useState, type ReactNode } from "react";

import { useProject } from "../api/catalog.ts";
import type { Schemas } from "../api/client.ts";
import { NewOrgDialog } from "../org/NewOrgDialog.tsx";
import { CustomizeProjectDialog } from "../projects/CustomizeProjectDialog.tsx";
import { NewProjectDialog } from "../projects/ProjectDialogs.tsx";
import { InstallHelp } from "./InstallHelp.tsx";
import { navigate, paths } from "./router.ts";

type Project = Schemas["Project"];

type Asked =
  | {
      readonly kind: "new-project";
      readonly org: string;
      /** Goes on to a first server, for an organisation with no project to put one in. */
      readonly forServer?: boolean;
    }
  | { readonly kind: "customize-project"; readonly org: string; readonly project: Project }
  | { readonly kind: "new-org" }
  | { readonly kind: "install-help" };

const OpenContext = createContext<(asked: Asked) => void>(() => {});

/** Opens one of the dialogs that several places offer: the sidebar, Fleet, the Settings hub. */
export const useShellDialog = () => useContext(OpenContext);

function Customize({
  org,
  project,
  onClose,
}: {
  readonly org: string;
  readonly project: Project;
  readonly onClose: () => void;
}) {
  // Read live, so the dialog notices a change someone else saves meanwhile.
  const live = useProject(org, project.id).data?.project ?? project;
  return <CustomizeProjectDialog project={live} onClose={onClose} />;
}

/**
 * Holds those dialogs above both shells. A rotation or a resize swaps the sidebar for the dock and a
 * phone's list for the desktop's cards, and a dialog that lived in one of them would take its draft along.
 */
export function ShellDialogs({ children }: { readonly children: ReactNode }) {
  const [asked, setAsked] = useState<Asked | null>(null);
  const close = () => setAsked(null);
  return (
    <OpenContext value={setAsked}>
      {children}
      {asked?.kind === "new-project" ? (
        <NewProjectDialog org={asked.org} forServer={asked.forServer === true} onClose={close} />
      ) : asked?.kind === "customize-project" ? (
        <Customize org={asked.org} project={asked.project} onClose={close} />
      ) : asked?.kind === "new-org" ? (
        <NewOrgDialog onCreated={(made) => navigate(paths.home(made.id))} onClose={close} />
      ) : asked?.kind === "install-help" ? (
        <InstallHelp onClose={close} />
      ) : null}
    </OpenContext>
  );
}
