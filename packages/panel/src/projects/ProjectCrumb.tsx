import { useQuery } from "@tanstack/react-query";

import { projectQuery } from "../api/catalog.ts";
import { Link } from "../navigation/Link.tsx";
import { paths } from "../navigation/router.ts";

export function ProjectCrumb({ org, project }: { readonly org: string; readonly project: string }) {
  const snapshot = useQuery(projectQuery(project));
  return (
    <Link to={paths.project(org, project)} className="hover:text-foreground">
      {snapshot.data?.project.name ?? "Project"}
    </Link>
  );
}
