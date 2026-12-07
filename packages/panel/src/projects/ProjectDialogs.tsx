import { useCreateProject, useRenameProject } from "../api/catalog.ts";
import type { Schemas } from "../api/client.ts";
import { usePinned } from "../api/seen.ts";
import { navigate, paths } from "../navigation/router.ts";
import { NameDialog } from "../ui/NameDialog.tsx";

export const PROJECT_SHARING =
  "Servers in a project share its variables and private network: give friends' servers their own project.";

export function NewProjectDialog({
  org,
  forServer = false,
  onClose,
}: {
  readonly org: string;
  readonly forServer?: boolean;
  readonly onClose: () => void;
}) {
  const create = useCreateProject(org);
  const next = forServer ? paths.newServer : paths.project;
  return (
    <NameDialog
      title={forServer ? "Name your first project" : "New project"}
      description={
        forServer
          ? `Servers live in projects, which group servers that work together. ${PROJECT_SHARING} You can rename it later.`
          : PROJECT_SHARING
      }
      initial=""
      submitLabel={forServer ? "Create project and continue" : "Create project"}
      pending={create.isPending}
      error={create.error}
      onClose={onClose}
      onSubmit={(name) =>
        create.mutate(name, {
          onSuccess: (made) => {
            onClose();
            if (made !== undefined && "id" in made) navigate(next(org, made.id));
          },
        })
      }
    />
  );
}

export function RenameProjectDialog({
  project,
  onClose,
}: {
  readonly project: Schemas["Project"];
  readonly onClose: () => void;
}) {
  const rename = useRenameProject();
  const pinned = usePinned(project);
  return (
    <NameDialog
      title="Rename project"
      initial={project.name}
      submitLabel="Rename"
      pending={rename.isPending}
      error={rename.error}
      onClose={onClose}
      onSubmit={(name) =>
        rename.mutate(
          { project: project.id, name, revision: pinned.revision },
          { onSuccess: onClose },
        )
      }
    />
  );
}
