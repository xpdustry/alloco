import { useQuery } from "@tanstack/react-query";

import { useCapabilities } from "../api/capabilities.ts";
import { orgRecipesQuery, orgsQuery, projectsQuery } from "../api/catalog.ts";
import type { Schemas } from "../api/client.ts";
import { Link } from "../navigation/Link.tsx";
import { navigate, paths } from "../navigation/router.ts";
import { useShell } from "../navigation/shell.ts";
import { Button } from "../ui/Button.tsx";
import { cn } from "../ui/cn.ts";
import { Icon } from "../ui/Icons.tsx";
import { ProblemBanner } from "../ui/ProblemBanner.tsx";
import { ROUND } from "../ui/ScreenHeader.tsx";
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
  const unread = [offered, list].filter((query) => query.isError);
  const unchecked = gates.filter((gate) => gate.state === "failed");
  const error = unread[0]?.error ?? unchecked[0]?.error;
  const retry =
    unread.length + unchecked.length === 0
      ? undefined
      : () => {
          for (const query of unread) void query.refetch();
          for (const gate of unchecked) gate.retry();
        };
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

/** Why nothing can be deployed here. A recipe's own header leaves the button out, so its page says it. */
export function DeployNotice({
  deploy,
  recipe,
}: {
  readonly deploy: Deploy;
  /** On its own page, a recipe the organisation may not run says so. */
  readonly recipe?: Schemas["Recipe"];
}) {
  if (deploy.org === null)
    return (
      <Link className="text-sm underline phone:px-4 phone:py-2" to={paths.orgs}>
        Choose an organisation to deploy a recipe
      </Link>
    );
  if (!deploy.retry) {
    if (deploy.checking || recipe === undefined) return null;
    const where = deploy.name ?? "this organisation";
    if (!deploy.recipes.has(recipe.id))
      return (
        <p className="text-sm text-muted-foreground phone:px-4 phone:py-2">
          Unavailable in {where}.{" "}
          <Link className="underline underline-offset-2" to={paths.org(deploy.org, "settings")}>
            Organisation settings
          </Link>
        </p>
      );
    return deploy.projects.length > 0 ? null : (
      <p className="text-sm text-muted-foreground phone:px-4 phone:py-2">
        No project in {where} you can deploy to.
      </p>
    );
  }
  return (
    <ProblemBanner
      className="phone:mx-4"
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
  const phone = useShell() === "phone";
  const [first] = projects;
  if (org === null) return null;
  if (deploy.retry) return null;
  if (deploy.checking)
    return (
      <Button loading size={primary ? "default" : "sm"}>
        Deploy <Icon name="chevronDown" />
      </Button>
    );
  if (!deploy.recipes.has(recipe.id)) return primary ? null : <span>Unavailable</span>;
  if (!first) return null;
  const pick = (project: string) =>
    navigate(`${paths.newServer(org, project)}?recipe=${encodeURIComponent(recipe.id)}`);
  const props = {
    "aria-label": `Deploy ${recipe.name}`,
    className: primary ? (phone ? cn(ROUND, "w-auto px-3.5") : undefined) : "text-foreground",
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
      <DropdownMenuContent align="end" className="w-auto max-w-72 min-w-48 phone:min-w-64">
        <DropdownMenuGroup>
          <DropdownMenuLabel className="wrap-anywhere phone:px-3 phone:py-2">
            {name ? `Deploy in ${name}` : "Choose a project"}
          </DropdownMenuLabel>
          {projects.map((project) => (
            <DropdownMenuItem
              className="phone:px-3"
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
