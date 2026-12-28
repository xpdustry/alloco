import { Access, Bytes, Catalog, Ids, Runtime } from "@alloco/contract";
import * as Arr from "effect/Array";
import { Argument, CliError, Command, Flag } from "effect/cli";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SchemaGetter from "effect/SchemaGetter";

import * as Calls from "./ApiCalls.ts";
import type * as Client from "./ApiClient.ts";
import * as Args from "./CliArgs.ts";
import { usage } from "./CliErrors.ts";
import * as Render from "./CliRender.ts";
import * as Res from "./CliResource.ts";
import { orgApprovedDomains, orgDomainVerification } from "./DomainCommands.ts";
import * as Parents from "./ResourceParentClient.ts";

const mibText = (mib: number | null) =>
  mib === null ? "unlimited" : Bytes.format(mib * Bytes.MiB);

const budgetText = (budget: Access.Budget) =>
  `${budget.cpuMillis === null ? "unlimited CPU" : `${budget.cpuMillis} mCPU`}, ${mibText(budget.memoryMiB)} memory, ${mibText(budget.diskMiB)} disk`;

const allowedText = (ids: ReadonlyArray<Ids.RecipeId> | null) =>
  ids === null ? "all" : ids.length === 0 ? "none" : Arr.join(ids, ", ");

const policyFields = (policy: Access.RecipePolicy) =>
  [
    ["recipes only", policy.recipesOnly ? "yes" : "no"],
    ["allowed recipes", allowedText(policy.allowedRecipeIds)],
  ] as const;

const orgs = Render.presenter({
  item: Access.Organisation,
  list: Access.OrganisationList,
  snapshot: { schema: Access.OrganisationSnapshot, get: (s) => s.organisation },
  items: (l) => l.organisations,
  headers: ["ORG", "NAME", "BUDGET"],
  row: (o) => [o.id, o.name, budgetText(o.budget)],
  fields: (o) => [
    ["id", o.id],
    ["name", o.name],
    ["budget", budgetText(o.budget)],
    ...policyFields(o.recipePolicy),
    [
      "ports",
      Arr.join(
        Arr.map(o.portRanges, (r) => `${r.fromPort}-${r.toPort} (${r.id})`),
        ", ",
      ) || "-",
    ],
    ["revision", String(o.revision)],
  ],
});

const showPolicy = Render.fieldsAnswer(Access.RecipePolicy, policyFields);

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

const orgRevision = (api: Client.V1, { org }: { readonly org: Ids.OrgId }) =>
  Effect.map(
    api.access.getOrganisation({ params: { orgId: org } }),
    (r) => r.organisation.revision,
  );

const orgList = Res.readCmd(
  "list",
  "List visible organisations",
  {},
  (api) => api.access.listOrganisations(),
  orgs.list,
);

const orgGet = Res.readCmd(
  "get",
  "Show organisation budget, recipe policy, and port ranges",
  { org: Args.org },
  (api, { org }) => api.access.getOrganisation({ params: { orgId: org } }),
  orgs.snapshot,
);

const orgCreate = Res.sendCmd(
  "create",
  "Create an organisation with a resource budget (node.orgs)",
  { name: Args.name("Organisation name"), ...budgetFlags },
  (api, { name, cpuMillis, memoryMiB, diskMiB }) =>
    api.access.createOrganisation({ payload: { name, budget: { cpuMillis, memoryMiB, diskMiB } } }),
  orgs.one,
);

const orgBudget = Res.revisedCmd(
  "budget",
  "Update an organisation's resource budget (node.orgs)",
  { org: Args.org, ...budgetFlags },
  orgRevision,
  (api, { org, cpuMillis, memoryMiB, diskMiB }, revision) =>
    api.access.setBudget({
      params: { orgId: org },
      payload: { cpuMillis, memoryMiB, diskMiB, revision },
    }),
  orgs.one,
);

const orgRename = Res.revisedCmd(
  "rename",
  "Rename an organisation",
  { org: Args.org, name: Args.newName },
  orgRevision,
  (api, { org, name }, revision) =>
    api.access.updateOrganisation({ params: { orgId: org }, payload: { name, revision } }),
  orgs.one,
);

const orgDelete = Res.deleteCmd(
  "delete",
  "Delete an organisation without projects, backup policies, or integrations (node.orgs.delete)",
  { org: Args.org },
  (api, { org }) => api.access.deleteOrganisation({ params: { orgId: org } }),
  ({ org }) => [`deleted ${org}`, { orgId: org }],
);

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
        Arr.map((yield* api.catalog.listRecipes({ query: {} })).recipes, (r) => [r.slug, r.id]),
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
              (r) => r.organisation.recipePolicy,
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
        ).pipe(Effect.flatMap(orgs.one)),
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
        Arr.map(hold.users, (u) =>
          u.kind === "runtime" ? "runtime" : `${u.operationId} step ${u.step}`,
        ),
        ", ",
      ) || Render.orDash(hold.ownerOperationId),
    ]),
    "(no holds)",
  ),
]);

const orgUsage = Res.readCmd(
  "usage",
  "Show what an organisation holds against its budget, and what is free",
  { org: Args.org },
  (api, { org }) => api.runtime.getOrganisationUsage({ params: { orgId: org } }),
  showUsage,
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

const portRanges = Res.group(
  "port-range",
  "Manage the public port ranges an organisation may publish on",
  [
    Res.sendCmd(
      "add",
      "Let an organisation publish another range of public ports (node.orgs)",
      { range: portRange("Public ports to add"), org: Args.orgFlag },
      (api, { org, range }) => api.access.addPortRange({ params: { orgId: org }, payload: range }),
      Render.answer(Access.PortRange, (r) => [`added ${r.fromPort}-${r.toPort} (${r.id})`]),
    ),
    Res.revisedCmd(
      "set",
      "Replace all of an organisation's port ranges; published ports must stay inside them (node.orgs)",
      {
        ranges: portRange("Every range the organisation keeps").pipe(Argument.atLeast(0)),
        org: Args.orgFlag,
      },
      orgRevision,
      (api, { org, ranges }, revision) =>
        api.access.setPortRanges({ params: { orgId: org }, payload: { ranges, revision } }),
      orgs.one,
    ),
    Res.deleteCmd(
      "release",
      "Take a port range back from an organisation (node.orgs)",
      {
        range: Args.argument(
          "range",
          Ids.PortRangeId,
          "Port range ID (rng_...), as org get lists it",
        ),
      },
      (api, { range }) =>
        Effect.flatMap(Parents.orgOf(api, range), (orgId) =>
          api.access.releasePortRange({ params: { orgId, rangeId: range } }),
        ),
      ({ range }) => [`released ${range}`, { rangeId: range }],
    ),
  ],
);

export const org = Res.group(
  "org",
  "Manage organisations, budgets, recipe policies, port ranges, and usage",
  [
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
  ],
);

const projects = Render.presenter({
  item: Catalog.Project,
  list: Catalog.ProjectList,
  snapshot: { schema: Catalog.ProjectSnapshot, get: (s) => s.project },
  items: (l) => l.projects,
  headers: ["PROJECT", "NAME", "ORG", "SUBNET"],
  row: (p) => [p.id, p.name, p.organisationId, p.subnet],
  fields: (p) => [
    ["id", p.id],
    ["name", p.name],
    ["org", p.organisationId],
    ["subnet", p.subnet],
    ["revision", String(p.revision)],
  ],
});

const allProjects = Effect.fn("Orgs.allProjects")(function* (api: Client.V1) {
  const listed = yield* api.access.listOrganisations();
  const lists = yield* Effect.forEach(
    listed.organisations,
    (one) => api.catalog.listProjects({ params: { orgId: one.id } }),
    { concurrency: 4 },
  );
  return { cursor: listed.cursor, projects: Arr.flatMap(lists, (l) => l.projects) };
});

export const project = Res.group("project", "Manage projects and their private networks", [
  Res.readCmd(
    "list",
    "List projects in an organisation or across all visible ones",
    { org: Args.orgFlag.pipe(Flag.optional) },
    (api, { org }) =>
      Option.match(org, {
        onNone: () => allProjects(api),
        onSome: (orgId) => api.catalog.listProjects({ params: { orgId } }),
      }),
    projects.list,
  ),
  Res.readCmd(
    "get",
    "Show project details",
    { project: Args.project },
    (api, { project }) => api.catalog.getProject({ params: { projectId: project } }),
    projects.snapshot,
  ),
  Res.sendCmd(
    "create",
    "Create a project with its own private network",
    { org: Args.orgFlag, name: Args.name("Project name") },
    (api, { org, name }) =>
      api.catalog.createProject({ params: { orgId: org }, payload: { name } }),
    projects.one,
  ),
  Res.revisedCmd(
    "rename",
    "Rename a project",
    { project: Args.project, name: Args.newName },
    (api, { project }) =>
      Effect.map(
        api.catalog.getProject({ params: { projectId: project } }),
        (r) => r.project.revision,
      ),
    (api, { project, name }, revision) =>
      api.catalog.updateProject({ params: { projectId: project }, payload: { name, revision } }),
    projects.one,
  ),
  Res.deleteCmd(
    "delete",
    "Delete an empty project",
    { project: Args.project },
    (api, { project }) => api.catalog.deleteProject({ params: { projectId: project } }),
    ({ project }) => [`deleted ${project}`, { projectId: project }],
  ),
]);
