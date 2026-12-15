import { useQuery } from "@tanstack/react-query";

import { useCapabilities } from "../api/capabilities.ts";
import { orgRecipesQuery, orgsQuery, projectsQuery } from "../api/catalog.ts";
import type { Schemas } from "../api/client.ts";
import { Link } from "../navigation/Link.tsx";
import { navigate, paths } from "../navigation/router.ts";
import { Button } from "../ui/Button.tsx";
import { Icon } from "../ui/Icons.tsx";
import { ProblemBanner } from "../ui/ProblemBanner.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "../ui/shadcn/dropdown-menu.tsx";
import { Tooltip } from "../ui/Tooltip.tsx";

export const useDeploy = (org: string | null) => {
  const name = useQuery(orgsQuery).data?.organisations.find((each) => each.id === org)?.name;
  const offered = useQuery({ ...orgRecipesQuery(org ?? ""), enabled: org !== null });
  const list = useQuery({ ...projectsQuery(org ?? ""), enabled: org !== null });
  const projects = list.data?.projects;
  const gates = useCapabilities(
    projects?.map((project) => ({ action: "unit.create", targets: { project: project.id } })) ?? [],
  );
  const failure = gates.find((gate) => gate.state === "failed");
  const failed = [offered, list].find((query) => query.isError);
  const retry = failed ? () => void failed.refetch() : failure?.retry;
  const error = failed?.error ?? failure?.error;
  const eligible = projects?.filter((_, index) => gates[index]?.allowed === true) ?? [];
  // A new project triggers a fresh check for just that project. Keep the existing menu
  // mounted as it arrives, but never offer a one-click destination until all checks settle.
  const checking =
    !offered.data ||
    !projects ||
    (eligible.length < 2 && gates.some((gate) => gate.state === "checking"));
  return {
    org,
    name,
    checking,
    error,
    retry,
    recipes: new Set(offered.data?.recipes.map((recipe) => recipe.id)),
    projects: eligible,
  };
};

export type Deploy = ReturnType<typeof useDeploy>;

export function DeployNotice({ deploy }: { readonly deploy: Deploy }) {
  if (deploy.org === null)
    return (
      <Link className="text-sm underline max-md:px-4 max-md:py-2" to={paths.orgs}>
        Choose an organisation to deploy a recipe
      </Link>
    );
  if (!deploy.retry) return null;
  return (
    <ProblemBanner
      className="max-md:mx-4"
      title="Could not check deployment access"
      error={deploy.error}
      onRetry={deploy.retry}
    />
  );
}

function Action({
  recipe,
  deploy,
  primary,
  blocked,
}: {
  readonly recipe: Schemas["Recipe"];
  readonly deploy: Deploy;
  readonly primary: boolean;
  readonly blocked: string | null;
}) {
  const { org, name, projects } = deploy;
  const [first] = projects;
  if (org === null) return null;
  if (deploy.retry) return null;
  if (deploy.checking)
    return (
      <Button loading size={primary ? "default" : "sm"} className="pointer-coarse:min-h-10">
        Deploy <Icon name="chevronDown" />
      </Button>
    );
  if (!deploy.recipes.has(recipe.id))
    return primary ? (
      <Link
        className="max-w-48 truncate underline underline-offset-2"
        to={paths.org(org, "settings")}
      >
        {name ? `Unavailable in ${name}` : "Check organisation settings"}
      </Link>
    ) : (
      <span>Unavailable</span>
    );
  if (!first) return primary ? <span>No eligible projects</span> : null;
  const pick = (project: string) =>
    navigate(`${paths.newServer(org, project)}?recipe=${encodeURIComponent(recipe.id)}`);
  const props = {
    "aria-label": `Deploy ${recipe.name}`,
    className: primary ? "pointer-coarse:min-h-10" : "text-foreground pointer-coarse:min-h-10",
    variant: primary ? ("default" as const) : ("outline" as const),
    size: primary ? ("default" as const) : ("sm" as const),
  };
  if (blocked)
    return (
      <Tooltip content={blocked}>
        <Button {...props} disabled focusableWhenDisabled>
          Deploy{projects.length > 1 ? <Icon name="chevronDown" /> : null}
        </Button>
      </Tooltip>
    );
  if (projects.length === 1)
    return (
      <Button {...props} onClick={() => pick(first.id)}>
        Deploy
      </Button>
    );
  return (
    <DropdownMenu>
      <DropdownMenuTrigger render={<Button {...props} />}>
        Deploy <Icon name="chevronDown" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-auto max-w-72 min-w-48 max-md:min-w-64">
        <DropdownMenuGroup>
          <DropdownMenuLabel className="wrap-anywhere max-md:px-3 max-md:py-2">
            {name ? `Deploy in ${name}` : "Choose a project"}
          </DropdownMenuLabel>
          {projects.map((project) => (
            <DropdownMenuItem
              className="max-md:min-h-11 max-md:px-3"
              key={project.id}
              onClick={() => pick(project.id)}
            >
              <Icon name="folder" />
              <span className="min-w-0 wrap-anywhere">{project.name}</span>
            </DropdownMenuItem>
          ))}
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function DeployButton({
  recipe,
  deploy,
  primary = false,
  blocked = null,
}: {
  readonly recipe: Schemas["Recipe"];
  readonly deploy: Deploy;
  readonly primary?: boolean;
  readonly blocked?: string | null;
}) {
  return (
    <span className="inline-flex min-h-7 max-w-full min-w-0 items-center text-xs text-muted-foreground">
      <Action recipe={recipe} deploy={deploy} primary={primary} blocked={blocked} />
    </span>
  );
}
