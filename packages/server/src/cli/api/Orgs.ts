import { Access, Catalog, Ids, Runtime } from "@alloco/contract";
import { Bytes } from "@alloco/contract/pure";
import * as Arr from "effect/Array";
import { Argument, CliError, Command, Flag } from "effect/cli";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SchemaGetter from "effect/SchemaGetter";

import * as Args from "./Args.ts";
import * as Calls from "./Calls.ts";
import * as Client from "./Client.ts";
import { usage } from "./Exit.ts";
import * as Render from "./Render.ts";

const mibText = (mib: number | null) =>
  mib === null ? "unlimited" : Bytes.format(mib * Bytes.MiB);

const budgetText = (budget: Access.Budget) =>
  `${budget.cpuMillis === null ? "unlimited CPU" : `${budget.cpuMillis} mCPU`}, ${mibText(budget.memoryMiB)} memory, ${mibText(budget.diskMiB)} disk`;

const showOrgs = Render.answer(Access.OrganisationList, (list) =>
  Render.table(
    ["ORG", "NAME", "BUDGET"],
    Arr.map(list.organisations, (org) => [org.id, org.name, budgetText(org.budget)]),
  ),
);

const allowedText = (ids: ReadonlyArray<Ids.RecipeId> | null) => {
  if (ids === null) return "all";
  return ids.length === 0 ? "none" : Arr.join(ids, ", ");
};

const policyFields = (policy: Access.RecipePolicy) =>
  [
    ["recipes only", policy.recipesOnly ? "yes" : "no"],
    ["allowed recipes", allowedText(policy.allowedRecipeIds)],
  ] as const;

const orgLines = (org: Access.Organisation) =>
  Render.fields([
    ["id", org.id],
    ["name", org.name],
    ["budget", budgetText(org.budget)],
    ...policyFields(org.recipePolicy),
    [
      "ports",
      Arr.join(
        Arr.map(org.portRanges, (range) => `${range.fromPort}-${range.toPort} (${range.id})`),
        ", ",
      ) || "-",
    ],
    ["revision", String(org.revision)],
  ]);

const showOrg = Render.answer(Access.OrganisationSnapshot, (snapshot) =>
  orgLines(snapshot.organisation),
);
const showOrgChanged = Render.answer(Access.Organisation, orgLines);
const showPolicy = Render.answer(Access.RecipePolicy, (policy) =>
  Render.fields(policyFields(policy)),
);

const budgetFlags = {
  cpuMillis: Args.budgetAxis(
    "cpu-millis",
    Access.Budget.fields.cpuMillis,
    "CPU budget in millicores, or `unlimited`",
  ),
  memoryMiB: Args.budgetAxis(
    "memory-mib",
    Access.Budget.fields.memoryMiB,
    "Memory budget in MiB, or `unlimited`",
  ),
  diskMiB: Args.budgetAxis(
    "disk-mib",
    Access.Budget.fields.diskMiB,
    "Disk budget in MiB, or `unlimited`",
  ),
};

const orgList = Command.make("list", {}, () =>
  Calls.read((api) => api.access.listOrganisations(), showOrgs),
).pipe(Command.withDescription("List visible organisations"));

const orgGet = Command.make("get", { org: Args.org }, ({ org }) =>
  Calls.read((api) => api.access.getOrganisation({ params: { orgId: org } }), showOrg),
).pipe(Command.withDescription("Show organisation budget, recipe policy, and port ranges"));

const orgCreate = Command.make(
  "create",
  { name: Args.name("Organisation name"), ...budgetFlags, approval: Calls.approval },
  ({ name, cpuMillis, memoryMiB, diskMiB, approval }) =>
    Calls.send(approval, (api, headers) =>
      api.access.createOrganisation({
        headers,
        payload: { name, budget: { cpuMillis, memoryMiB, diskMiB } },
      }),
    ).pipe(Effect.flatMap(showOrgChanged)),
).pipe(Command.withDescription("Create an organisation with a resource budget (node admin)"));

const orgRevision = (api: Client.V1, org: Ids.OrgId) =>
  Effect.map(
    api.access.getOrganisation({ params: { orgId: org } }),
    (read) => read.organisation.revision,
  );

const orgBudget = Command.make(
  "budget",
  { org: Args.org, ...budgetFlags, revision: Args.revision, approval: Calls.approval },
  ({ org, cpuMillis, memoryMiB, diskMiB, revision, approval }) =>
    Calls.revise(
      approval,
      revision,
      (api) => orgRevision(api, org),
      (api, headers, based) =>
        api.access.setBudget({
          params: { orgId: org },
          headers,
          payload: { cpuMillis, memoryMiB, diskMiB, revision: based },
        }),
    ).pipe(Effect.flatMap(showOrgChanged)),
).pipe(Command.withDescription("Update an organisation's resource budget (node admin)"));

const orgRename = Command.make(
  "rename",
  { org: Args.org, name: Args.newName, revision: Args.revision, approval: Calls.approval },
  ({ org, name, revision, approval }) =>
    Calls.revise(
      approval,
      revision,
      (api) => orgRevision(api, org),
      (api, headers, based) =>
        api.access.updateOrganisation({
          params: { orgId: org },
          headers,
          payload: { name, revision: based },
        }),
    ).pipe(Effect.flatMap(showOrgChanged)),
).pipe(Command.withDescription("Rename an organisation"));

const orgDelete = Command.make(
  "delete",
  { org: Args.org, approval: Calls.approval },
  ({ org, approval }) =>
    Calls.send(approval, (api, headers) =>
      api.access.deleteOrganisation({ params: { orgId: org }, headers }),
    ).pipe(Effect.andThen(Render.done(`deleted ${org}`, { orgId: org }))),
).pipe(
  Command.withDescription(
    "Delete an organisation without projects, backup policies, or integrations (node admin)",
  ),
);

/** `--allow` as given: `null` for `all`, no recipes for `none`, else recipe IDs or slugs. */
const allow = Flag.String("allow").pipe(
  Flag.withMetavar("RECIPE"),
  Flag.withDescription(
    "Recipe new servers may run, by ID or slug (repeatable, replaces the list); `all` or `none`",
  ),
  Flag.atLeast(0),
  Flag.mapEffect(
    (
      given,
    ): Effect.Effect<Option.Option<ReadonlyArray<string> | null>, CliError.ValidationError> => {
      if (given.length === 0) return Effect.succeedNone;
      if (given.length === 1 && given[0] === "all") return Effect.succeedSome(null);
      if (given.length === 1 && given[0] === "none") return Effect.succeedSome([]);
      return given.includes("all") || given.includes("none")
        ? Effect.fail(
            CliError.ValidationError.make({
              message: "--allow all and --allow none stand alone, without recipes",
            }),
          )
        : Effect.succeedSome(given);
    },
  ),
);

const isRecipeId = Schema.is(Ids.RecipeId);

const recipeIdsOf = Effect.fn("Orgs.recipeIdsOf")(function* (
  api: Client.V1,
  given: ReadonlyArray<string>,
) {
  const bySlug = Arr.every(given, isRecipeId)
    ? new Map<string, Ids.RecipeId>()
    : new Map(
        Arr.map((yield* api.catalog.listRecipes({ query: {} })).recipes, (recipe) => [
          recipe.slug,
          recipe.id,
        ]),
      );
  const ids: Array<Ids.RecipeId> = [];
  for (const one of given) {
    const id = isRecipeId(one) ? one : bySlug.get(one);
    if (id === undefined) return yield* usage(`no recipe has the slug "${one}"`);
    ids.push(id);
  }
  return ids;
});

const orgRecipePolicy = Command.make(
  "recipe-policy",
  {
    org: Args.org,
    recipesOnly: Flag.Boolean("recipes-only").pipe(
      Flag.withDescription(
        "Run only recipe servers, never images, processes, or Git builds (--recipes-only), or allow them again (--no-recipes-only)",
      ),
      Flag.optional,
    ),
    allow,
    revision: Args.revision,
    approval: Calls.approval,
  },
  ({ org, recipesOnly, allow: allowed, revision, approval }) =>
    Option.isNone(recipesOnly) && Option.isNone(allowed)
      ? Calls.read(
          (api) =>
            Effect.map(
              api.access.getOrganisation({ params: { orgId: org } }),
              (read) => read.organisation.recipePolicy,
            ),
          showPolicy,
        )
      : Calls.send(approval, (api, headers) =>
          Effect.gen(function* () {
            const { organisation } = yield* api.access.getOrganisation({ params: { orgId: org } });
            const current = organisation.recipePolicy;
            const allowedRecipeIds = yield* Option.match(allowed, {
              onNone: () => Effect.succeed(current.allowedRecipeIds),
              onSome: (given) => (given === null ? Effect.succeed(null) : recipeIdsOf(api, given)),
            });
            return yield* api.access.setRecipePolicy({
              params: { orgId: org },
              headers,
              payload: {
                recipesOnly: Option.getOrElse(recipesOnly, () => current.recipesOnly),
                allowedRecipeIds,
                revision: Option.getOrElse(revision, () => organisation.revision),
              },
            });
          }),
        ).pipe(Effect.flatMap(showOrgChanged)),
).pipe(
  Command.withDescription(
    "Show an organisation's recipe policy, or change what its servers may run (node admin)",
  ),
);

const freeText = (amount: number | null, show: (value: number) => string) =>
  amount === null ? "unlimited" : show(amount);

const showUsage = Render.answer(Runtime.OrganisationUsageSnapshot, ({ usage }) => [
  ...Render.fields([
    ["budget", budgetText(usage.budget)],
    [
      "held",
      `${usage.held.cpuMillis} mCPU, ${mibText(usage.held.memoryMiB)} memory, ${mibText(usage.held.diskMiB)} disk`,
    ],
    [
      "free",
      `${freeText(usage.free.cpuMillis, (cpu) => `${cpu} mCPU`)}, ${freeText(usage.free.memoryBytes, Bytes.format)} memory, ${freeText(usage.free.diskBytes, Bytes.format)} disk`,
    ],
  ]),
  ...Render.table(
    ["UNIT", "CPU", "MEMORY", "HELD BY"],
    Arr.map(usage.holds, (hold) => [
      Render.orDash(hold.unitId),
      `${hold.cpuMillis} mCPU`,
      mibText(hold.memoryMiB),
      Arr.join(
        Arr.map(hold.users, (user) =>
          user.kind === "runtime" ? "runtime" : `${user.operationId} step ${user.step}`,
        ),
        ", ",
      ) || Render.orDash(hold.ownerOperationId),
    ]),
    "(no holds)",
  ),
]);

const orgUsage = Command.make("usage", { org: Args.org }, ({ org }) =>
  Calls.read((api) => api.runtime.getOrganisationUsage({ params: { orgId: org } }), showUsage),
).pipe(
  Command.withDescription("Show what an organisation holds against its budget, and what is free"),
);

const PortRangeText = Schema.String.check(Schema.isPattern(/^\d+(?:-\d+)?$/u)).pipe(
  Schema.decodeTo(Access.PortRangeCreate, {
    decode: SchemaGetter.transform((text: string) => {
      const [from = "", to = from] = text.split("-");
      return { fromPort: Number(from), toPort: Number(to) };
    }),
    encode: SchemaGetter.transform((range) => `${range.fromPort}-${range.toPort}`),
  }),
);

const portRange = (description: string) =>
  Argument.String("range").pipe(
    Argument.withDescription(`${description}: FROM-TO, or one PORT`),
    Argument.mapEffect(Args.parse(PortRangeText)),
  );

const showRange = Render.answer(Access.PortRange, (range) => [
  `added ${range.fromPort}-${range.toPort} (${range.id})`,
]);

const rangeAdd = Command.make(
  "add",
  { org: Args.org, range: portRange("Public ports to add"), approval: Calls.approval },
  ({ org, range, approval }) =>
    Calls.send(approval, (api, headers) =>
      api.access.addPortRange({ params: { orgId: org }, headers, payload: range }),
    ).pipe(Effect.flatMap(showRange)),
).pipe(
  Command.withDescription("Let an organisation publish another range of public ports (node admin)"),
);

const rangeSet = Command.make(
  "set",
  {
    org: Args.org,
    ranges: portRange("Every range the organisation keeps").pipe(Argument.atLeast(0)),
    revision: Args.revision,
    approval: Calls.approval,
  },
  ({ org, ranges, revision, approval }) =>
    Calls.revise(
      approval,
      revision,
      (api) => orgRevision(api, org),
      (api, headers, based) =>
        api.access.setPortRanges({
          params: { orgId: org },
          headers,
          payload: { ranges, revision: based },
        }),
    ).pipe(Effect.flatMap(showOrgChanged)),
).pipe(
  Command.withDescription(
    "Replace all of an organisation's port ranges; published ports must stay inside them (node admin)",
  ),
);

const rangeRelease = Command.make(
  "release",
  {
    org: Args.org,
    range: Args.argument("range", Ids.PortRangeId, "Port range ID (rng_...), as org get lists it"),
    approval: Calls.approval,
  },
  ({ org, range, approval }) =>
    Calls.send(approval, (api, headers) =>
      api.access.releasePortRange({ params: { orgId: org, rangeId: range }, headers }),
    ).pipe(Effect.andThen(Render.done(`released ${range}`, { rangeId: range }))),
).pipe(Command.withDescription("Take a port range back from an organisation (node admin)"));

const portRanges = Command.make("port-range").pipe(
  Command.withDescription("Manage the public port ranges an organisation may publish on"),
  Command.withSubcommands([rangeAdd, rangeSet, rangeRelease]),
);

export const org = Command.make("org").pipe(
  Command.withDescription("Manage organisations, budgets, recipe policies, port ranges, and usage"),
  Command.withSubcommands([
    orgList,
    orgGet,
    orgCreate,
    orgRename,
    orgBudget,
    orgUsage,
    orgRecipePolicy,
    portRanges,
    orgDelete,
  ]),
);

const projectRows = (projects: ReadonlyArray<Catalog.Project>) =>
  Render.table(
    ["PROJECT", "NAME", "ORG", "SUBNET"],
    Arr.map(projects, (project) => [
      project.id,
      project.name,
      project.organisationId,
      project.subnet,
    ]),
  );

const showProjects = Render.answer(Catalog.ProjectList, (list) => projectRows(list.projects));

const projectLines = (project: Catalog.Project) =>
  Render.fields([
    ["id", project.id],
    ["name", project.name],
    ["org", project.organisationId],
    ["subnet", project.subnet],
    ["revision", String(project.revision)],
  ]);

const showProject = Render.answer(Catalog.ProjectSnapshot, (snapshot) =>
  projectLines(snapshot.project),
);
const showProjectChanged = Render.answer(Catalog.Project, projectLines);

const allProjects = Effect.fn("Orgs.allProjects")(function* (api: Client.V1) {
  const orgs = yield* api.access.listOrganisations();
  const lists = yield* Effect.forEach(
    orgs.organisations,
    (one) => api.catalog.listProjects({ params: { orgId: one.id } }),
    { concurrency: 4 },
  );
  const list: typeof Catalog.ProjectList.Type = {
    cursor: orgs.cursor,
    projects: Arr.flatMap(lists, (listed) => listed.projects),
  };
  return list;
});

const projectList = Command.make("list", { org: Args.orgFlag.pipe(Flag.optional) }, ({ org }) =>
  Calls.read(
    (api) =>
      Option.match(org, {
        onNone: () => allProjects(api),
        onSome: (orgId) => api.catalog.listProjects({ params: { orgId } }),
      }),
    showProjects,
  ),
).pipe(Command.withDescription("List projects in an organisation or across all visible ones"));

const projectGet = Command.make("get", { project: Args.project }, ({ project }) =>
  Calls.read((api) => api.catalog.getProject({ params: { projectId: project } }), showProject),
).pipe(Command.withDescription("Show project details"));

const projectCreate = Command.make(
  "create",
  { org: Args.orgFlag, name: Args.name("Project name"), approval: Calls.approval },
  ({ org, name, approval }) =>
    Calls.send(approval, (api, headers) =>
      api.catalog.createProject({ params: { orgId: org }, headers, payload: { name } }),
    ).pipe(Effect.flatMap(showProjectChanged)),
).pipe(Command.withDescription("Create a project with its own private network"));

const projectRename = Command.make(
  "rename",
  { project: Args.project, name: Args.newName, revision: Args.revision, approval: Calls.approval },
  ({ project, name, revision, approval }) =>
    Calls.revise(
      approval,
      revision,
      (api) =>
        Effect.map(
          api.catalog.getProject({ params: { projectId: project } }),
          (read) => read.project.revision,
        ),
      (api, headers, based) =>
        api.catalog.updateProject({
          params: { projectId: project },
          headers,
          payload: { name, revision: based },
        }),
    ).pipe(Effect.flatMap(showProjectChanged)),
).pipe(Command.withDescription("Rename a project"));

const projectDelete = Command.make(
  "delete",
  { project: Args.project, approval: Calls.approval },
  ({ project, approval }) =>
    Calls.send(approval, (api, headers) =>
      api.catalog.deleteProject({ params: { projectId: project }, headers }),
    ).pipe(Effect.andThen(Render.done(`deleted ${project}`, { projectId: project }))),
).pipe(Command.withDescription("Delete an empty project"));

export const project = Command.make("project").pipe(
  Command.withDescription("Manage projects and their private networks"),
  Command.withSubcommands([projectList, projectGet, projectCreate, projectRename, projectDelete]),
);
