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
import { orgApprovedDomains, orgDomainVerification } from "./Domains.ts";
import { usage } from "./Exit.ts";
import * as Parents from "./Parents.ts";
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
  { name: Args.name("Organisation name"), ...budgetFlags },
  ({ name, cpuMillis, memoryMiB, diskMiB }) =>
    Calls.send((api) =>
      api.access.createOrganisation({
        payload: { name, budget: { cpuMillis, memoryMiB, diskMiB } },
      }),
    ).pipe(Effect.flatMap(showOrgChanged)),
).pipe(Command.withDescription("Create an organisation with a resource budget (node.orgs)"));

const orgRevision = (api: Client.V1, org: Ids.OrgId) =>
  Effect.map(
    api.access.getOrganisation({ params: { orgId: org } }),
    (read) => read.organisation.revision,
  );

const orgBudget = Command.make(
  "budget",
  { org: Args.org, ...budgetFlags, revision: Args.revision },
  ({ org, cpuMillis, memoryMiB, diskMiB, revision }) =>
    Calls.revise(
      revision,
      (api) => orgRevision(api, org),
      (api, based) =>
        api.access.setBudget({
          params: { orgId: org },
          payload: { cpuMillis, memoryMiB, diskMiB, revision: based },
        }),
    ).pipe(Effect.flatMap(showOrgChanged)),
).pipe(Command.withDescription("Update an organisation's resource budget (node.orgs)"));

const orgRename = Command.make(
  "rename",
  { org: Args.org, name: Args.newName, revision: Args.revision },
  ({ org, name, revision }) =>
    Calls.revise(
      revision,
      (api) => orgRevision(api, org),
      (api, based) =>
        api.access.updateOrganisation({
          params: { orgId: org },
          payload: { name, revision: based },
        }),
    ).pipe(Effect.flatMap(showOrgChanged)),
).pipe(Command.withDescription("Rename an organisation"));

const orgDelete = Command.make("delete", { org: Args.org }, ({ org }) =>
  Calls.send((api) => api.access.deleteOrganisation({ params: { orgId: org } })).pipe(
    Effect.andThen(Render.done(`deleted ${org}`, { orgId: org })),
  ),
).pipe(
  Command.withDescription(
    "Delete an organisation without projects, backup policies, or integrations (node.orgs.delete)",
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
  },
  ({ org, recipesOnly, allow: allowed, revision }) =>
    Option.isNone(recipesOnly) && Option.isNone(allowed)
      ? Calls.read(
          (api) =>
            Effect.map(
              api.access.getOrganisation({ params: { orgId: org } }),
              (read) => read.organisation.recipePolicy,
            ),
          showPolicy,
        )
      : Calls.send((api) =>
          Effect.gen(function* () {
            const { organisation } = yield* api.access.getOrganisation({ params: { orgId: org } });
            const current = organisation.recipePolicy;
            const allowedRecipeIds = yield* Option.match(allowed, {
              onNone: () => Effect.succeed(current.allowedRecipeIds),
              onSome: (given) => (given === null ? Effect.succeed(null) : recipeIdsOf(api, given)),
            });
            return yield* api.access.setRecipePolicy({
              params: { orgId: org },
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
    "Show an organisation's recipe policy, or change what its servers may run (node.orgs)",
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
    Argument.mapEffect(Args.parse(PortRangeText, "<range>")),
  );

const showRange = Render.answer(Access.PortRange, (range) => [
  `added ${range.fromPort}-${range.toPort} (${range.id})`,
]);

const rangeAdd = Command.make(
  "add",
  { range: portRange("Public ports to add"), org: Args.orgFlag },
  ({ org, range }) =>
    Calls.send((api) => api.access.addPortRange({ params: { orgId: org }, payload: range })).pipe(
      Effect.flatMap(showRange),
    ),
).pipe(
  Command.withDescription("Let an organisation publish another range of public ports (node.orgs)"),
);

const rangeSet = Command.make(
  "set",
  {
    ranges: portRange("Every range the organisation keeps").pipe(Argument.atLeast(0)),
    org: Args.orgFlag,
    revision: Args.revision,
  },
  ({ org, ranges, revision }) =>
    Calls.revise(
      revision,
      (api) => orgRevision(api, org),
      (api, based) =>
        api.access.setPortRanges({
          params: { orgId: org },
          payload: { ranges, revision: based },
        }),
    ).pipe(Effect.flatMap(showOrgChanged)),
).pipe(
  Command.withDescription(
    "Replace all of an organisation's port ranges; published ports must stay inside them (node.orgs)",
  ),
);

const rangeRelease = Command.make(
  "release",
  {
    range: Args.argument("range", Ids.PortRangeId, "Port range ID (rng_...), as org get lists it"),
  },
  ({ range }) =>
    Calls.send((api) =>
      Effect.flatMap(Parents.orgOf(api, range), (orgId) =>
        api.access.releasePortRange({ params: { orgId, rangeId: range } }),
      ),
    ).pipe(Effect.andThen(Render.done(`released ${range}`, { rangeId: range }))),
).pipe(Command.withDescription("Take a port range back from an organisation (node.orgs)"));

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
    orgDomainVerification,
    orgApprovedDomains,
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
  { org: Args.orgFlag, name: Args.name("Project name") },
  ({ org, name }) =>
    Calls.send((api) =>
      api.catalog.createProject({ params: { orgId: org }, payload: { name } }),
    ).pipe(Effect.flatMap(showProjectChanged)),
).pipe(Command.withDescription("Create a project with its own private network"));

const projectRename = Command.make(
  "rename",
  { project: Args.project, name: Args.newName, revision: Args.revision },
  ({ project, name, revision }) =>
    Calls.revise(
      revision,
      (api) =>
        Effect.map(
          api.catalog.getProject({ params: { projectId: project } }),
          (read) => read.project.revision,
        ),
      (api, based) =>
        api.catalog.updateProject({
          params: { projectId: project },
          payload: { name, revision: based },
        }),
    ).pipe(Effect.flatMap(showProjectChanged)),
).pipe(Command.withDescription("Rename a project"));

const projectDelete = Command.make("delete", { project: Args.project }, ({ project }) =>
  Calls.send((api) => api.catalog.deleteProject({ params: { projectId: project } })).pipe(
    Effect.andThen(Render.done(`deleted ${project}`, { projectId: project })),
  ),
).pipe(Command.withDescription("Delete an empty project"));

export const project = Command.make("project").pipe(
  Command.withDescription("Manage projects and their private networks"),
  Command.withSubcommands([projectList, projectGet, projectCreate, projectRename, projectDelete]),
);
