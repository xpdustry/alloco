/** Role and membership mutations invalidate capability checks immediately ahead of SSE rights.changed. */
import { infiniteQueryOptions, type QueryClient, queryOptions } from "@tanstack/react-query";

import { showing } from "../navigation/router.ts";
import { orgQuery } from "./catalog.ts";
import { api, dropListed, read, readQuery, send, useAction, type Schemas } from "./client.ts";
import { keys, roots } from "./keys.ts";
import type { Based } from "./seen.ts";

export const useCreateOrg = () =>
  useAction(
    (create: Schemas["OrganisationCreate"]) => send(api.POST("/v1/orgs", { body: create })),
    { inline: true, success: "Organisation created", invalidates: () => [roots.orgs] },
  );

/**
 * Shows the organisation as the node answered it, without waiting for the next read: another form on
 * its page may be about to save on the revision this one just moved.
 */
const showSaved = (
  saved: Schemas["Organisation"] | undefined,
  _variables: unknown,
  client: QueryClient,
) => {
  if (saved === undefined) return;
  client.setQueryData(orgQuery(saved.id).queryKey, (was) => was && { ...was, organisation: saved });
};

export const useRenameOrg = (org: string) =>
  useAction(
    (update: Based<Schemas["OrganisationUpdate"]>) =>
      send(
        api.PATCH("/v1/orgs/{orgId}", {
          params: { path: { orgId: org } },
          body: update,
        }),
      ),
    {
      inline: true,
      success: "Organisation renamed",
      landed: showSaved,
      invalidates: () => [roots.orgs],
    },
  );

export const useDeleteOrg = (org: string, leave: () => void) =>
  useAction(() => send(api.DELETE("/v1/orgs/{orgId}", { params: { path: { orgId: org } } })), {
    inline: true,
    success: "Organisation deleted",
    deletes: () => org,
    invalidates: () => [keys.orgs],
    landed: (_answer, _, client) => {
      dropListed(client, keys.orgs, "organisations", org);
      if (showing(org)) leave();
    },
  });

export const useAddPortRange = (org: string) =>
  useAction(
    (range: Schemas["PortRangeCreate"]) =>
      send(
        api.POST("/v1/orgs/{orgId}/port-ranges", {
          params: { path: { orgId: org } },
          body: range,
        }),
      ),
    { inline: true, success: "Port range added", invalidates: () => [roots.orgs] },
  );

export const useReleasePortRange = (org: string) =>
  useAction(
    (rangeId: string) =>
      send(
        api.DELETE("/v1/orgs/{orgId}/port-ranges/{rangeId}", {
          params: { path: { orgId: org, rangeId } },
        }),
      ),
    { inline: true, success: "Port range released", invalidates: () => [roots.orgs] },
  );

export const useSetRecipePolicy = (org: string) =>
  useAction(
    (policy: Based<Schemas["RecipePolicyUpdate"]>) =>
      send(
        api.PUT("/v1/orgs/{orgId}/recipe-policy", {
          params: { path: { orgId: org } },
          body: policy,
        }),
      ),
    {
      inline: true,
      success: "Recipe policy saved",
      landed: showSaved,
      invalidates: () => [roots.orgs, roots.recipes, roots.checks],
    },
  );

export const membershipsQuery = (scope: string) =>
  readQuery(keys.memberships(scope), (signal) =>
    api.GET("/v1/memberships", { params: { query: { scope } }, signal }),
  );

const RIGHTS = [roots.memberships, roots.roles, roots.checks, roots.people] as const;

export const useGrantMembership = () =>
  useAction(
    (grant: Schemas["MembershipGrant"]) => send(api.POST("/v1/memberships", { body: grant })),
    { inline: true, success: "Member added", invalidates: () => [...RIGHTS, keys.me] },
  );

export const useUpdateMembership = () =>
  useAction(
    ({
      membership,
      update,
    }: {
      readonly membership: string;
      readonly update: Schemas["MembershipUpdate"];
    }) =>
      send(
        api.PATCH("/v1/memberships/{membershipId}", {
          params: { path: { membershipId: membership } },
          body: update,
        }),
      ),
    { success: "Role updated", invalidates: () => [...RIGHTS, keys.me] },
  );

export const useRemoveMembership = () =>
  useAction(
    (membership: string) =>
      send(
        api.DELETE("/v1/memberships/{membershipId}", {
          params: { path: { membershipId: membership } },
        }),
      ),
    {
      inline: true,
      success: "Member removed",
      invalidates: () => [...RIGHTS, roots.orgs, keys.me],
    },
  );

/** Role and invite hooks take a home: an organisation's id, or `"node"` for the node's own. */
const ON_NODE = "node";

export const invitesQuery = (home: string) =>
  readQuery(keys.invites(home), (signal) =>
    home === ON_NODE
      ? api.GET("/v1/node/invites", { signal })
      : api.GET("/v1/orgs/{orgId}/invites", { params: { path: { orgId: home } }, signal }),
  );

/** Returns the one-time invite code once; the node stores only its hash. */
export const useCreateInvite = (home: string) =>
  useAction((invite: Schemas["InviteCreate"]) => send(api.POST("/v1/invites", { body: invite })), {
    inline: true,
    invalidates: () => [keys.invites(home)],
  });

export const useWithdrawInvite = (home: string) =>
  useAction(
    (invite: string) =>
      send(
        api.DELETE("/v1/invites/{inviteId}", {
          params: { path: { inviteId: invite } },
        }),
      ),
    { inline: true, success: "Invite withdrawn", invalidates: () => [keys.invites(home)] },
  );

export const useCreateRole = (home: string) =>
  useAction(
    (role: Schemas["RoleInput"]) =>
      send(
        home === ON_NODE
          ? api.POST("/v1/node/roles", { body: role })
          : api.POST("/v1/orgs/{orgId}/roles", { params: { path: { orgId: home } }, body: role }),
      ),
    { inline: true, success: "Role created", invalidates: () => [keys.roles(home)] },
  );

export const useUpdateRole = (home: string) =>
  useAction(
    ({ role, update }: { readonly role: string; readonly update: Based<Schemas["RoleUpdate"]> }) =>
      send(
        home === ON_NODE
          ? api.PATCH("/v1/node/roles/{roleId}", {
              params: { path: { roleId: role } },
              body: update,
            })
          : api.PATCH("/v1/orgs/{orgId}/roles/{roleId}", {
              params: { path: { orgId: home, roleId: role } },
              body: update,
            }),
      ),
    {
      inline: true,
      success: "Role saved",
      invalidates: () => [...RIGHTS, keys.me],
      // What it holds and where decides what may be added: both are read again on a stale save or
      // when a concurrent change turns an edit into a 403 refusal before the revision check runs.
      outdates: RIGHTS,
      refused: RIGHTS,
    },
  );

export const useDeleteRole = (home: string) =>
  useAction(
    (role: string) =>
      send(
        home === ON_NODE
          ? api.DELETE("/v1/node/roles/{roleId}", { params: { path: { roleId: role } } })
          : api.DELETE("/v1/orgs/{orgId}/roles/{roleId}", {
              params: { path: { orgId: home, roleId: role } },
            }),
      ),
    { inline: true, success: "Role deleted", invalidates: () => RIGHTS },
  );

export const integrationsQuery = (org: string) =>
  readQuery(keys.integrations(org), (signal) =>
    api.GET("/v1/orgs/{orgId}/integrations", { params: { path: { orgId: org } }, signal }),
  );

export const useCreateIntegration = (org: string) =>
  useAction(
    (integration: Schemas["IntegrationCreate"]) =>
      send(
        api.POST("/v1/orgs/{orgId}/integrations", {
          params: { path: { orgId: org } },
          body: integration,
        }),
      ),
    { inline: true, success: "Integration added", invalidates: () => [keys.integrations(org)] },
  );

export const useUpdateIntegration = (org: string) =>
  useAction(
    ({
      integration,
      update,
    }: {
      readonly integration: string;
      readonly update: Based<Schemas["IntegrationUpdate"]>;
    }) =>
      send(
        api.PATCH("/v1/orgs/{orgId}/integrations/{integrationId}", {
          params: { path: { orgId: org, integrationId: integration } },
          body: update,
        }),
      ),
    { inline: true, success: "Integration saved", invalidates: () => [keys.integrations(org)] },
  );

/** Posts a test message through a Discord integration; its answer says whether Discord took it. */
export const useTestIntegration = (org: string) =>
  useAction(
    (integration: string) =>
      send(
        api.POST("/v1/orgs/{orgId}/integrations/{integrationId}/test", {
          params: { path: { orgId: org, integrationId: integration } },
        }),
      ),
    { inline: true, invalidates: () => [keys.integrations(org)] },
  );

export const useDeleteIntegration = (org: string) =>
  useAction(
    (integration: string) =>
      send(
        api.DELETE("/v1/orgs/{orgId}/integrations/{integrationId}", {
          params: { path: { orgId: org, integrationId: integration } },
        }),
      ),
    {
      inline: true,
      success: "Integration deleted",
      invalidates: () => [keys.integrations(org), roots.domains],
    },
  );

export const recipeQuery = (recipe: string) =>
  readQuery(keys.recipe(recipe), (signal) =>
    api.GET("/v1/recipes/{recipeId}", { params: { path: { recipeId: recipe } }, signal }),
  );

export const recipeRevisionsQuery = (recipe: string) =>
  infiniteQueryOptions({
    queryKey: [...roots.recipes, "revisions", recipe],
    initialPageParam: "",
    queryFn: ({ signal, pageParam }) =>
      read(
        api.GET("/v1/recipes/{recipeId}/revisions", {
          params: {
            path: { recipeId: recipe },
            query: pageParam === "" ? { limit: "50" } : { before: pageParam, limit: "50" },
          },
          signal,
        }),
      ),
    getNextPageParam: (page) => page.nextBefore ?? undefined,
  });

export const previousRevisionQuery = (recipe: string, revision: string) =>
  queryOptions({
    queryKey: [...roots.recipes, "revisions", recipe, "before", revision],
    queryFn: ({ signal }) =>
      read(
        api.GET("/v1/recipes/{recipeId}/revisions", {
          params: { path: { recipeId: recipe }, query: { before: revision, limit: "1" } },
          signal,
        }),
      ).then((page) => page.revisions[0] ?? null),
    staleTime: Number.POSITIVE_INFINITY,
  });

/** Fetches one immutable recipe revision with its YAML (cached indefinitely). */
export const recipeRevisionQuery = (recipe: string, revision: string) =>
  queryOptions({
    queryKey: [...roots.recipes, "revision", recipe, revision],
    queryFn: ({ signal }) =>
      read(
        api.GET("/v1/recipes/{recipeId}/revisions/{revisionId}", {
          params: { path: { recipeId: recipe, revisionId: revision } },
          signal,
        }),
      ).then((snapshot) => snapshot.revision),
    staleTime: Number.POSITIVE_INFINITY,
  });

/** A recipe drafted from a server, read once when "Save as recipe" opens it. */
export const unitRecipeDraftQuery = (unit: string) =>
  queryOptions({
    queryKey: [...roots.recipes, "draft", unit],
    queryFn: ({ signal }) =>
      read(
        api.GET("/v1/units/{unitId}/recipe-draft", { params: { path: { unitId: unit } }, signal }),
      ),
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: 0,
  });

/** The node's own check of unsaved recipe YAML. It saves nothing. */
export const checkRecipe = (yaml: string, signal?: AbortSignal) =>
  read(
    api.POST("/v1/recipe-checks", { body: { yaml }, ...(signal === undefined ? {} : { signal }) }),
  );

export const useCreateRecipe = () =>
  useAction((recipe: Schemas["RecipeCreate"]) => send(api.POST("/v1/recipes", { body: recipe })), {
    inline: true,
    success: "Recipe added",
    invalidates: () => [roots.recipes],
  });

export const useUpdateRecipe = () =>
  useAction(
    ({
      recipe,
      update,
    }: {
      readonly recipe: string;
      readonly update: Based<Schemas["RecipeUpdate"]>;
    }) =>
      send(
        api.PATCH("/v1/recipes/{recipeId}", {
          params: { path: { recipeId: recipe } },
          body: update,
        }),
      ),
    { inline: true, success: "Recipe saved", invalidates: () => [roots.recipes] },
  );

export const useDeleteRecipe = (leave?: () => void) =>
  useAction(
    (recipe: string) =>
      send(
        api.DELETE("/v1/recipes/{recipeId}", {
          params: { path: { recipeId: recipe } },
        }),
      ),
    {
      inline: true,
      success: "Recipe deleted",
      deletes: (recipe) => recipe,
      invalidates: () => [keys.recipes],
      landed: (_answer, recipe, client) => {
        dropListed(client, keys.recipes, "recipes", recipe);
        if (showing(recipe)) leave?.();
      },
    },
  );
