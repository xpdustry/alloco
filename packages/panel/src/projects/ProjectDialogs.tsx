import { useCreateProject } from "../api/catalog.ts";
import { navigate, paths } from "../navigation/router.ts";
import { NameDialog } from "../ui/NameDialog.tsx";

const PROJECT_SHARING =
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
