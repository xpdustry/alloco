import { queryOptions, useQueryClient } from "@tanstack/react-query";

import { api, read, send, useAction, type Schemas } from "./client.ts";
import { forgetConsoles } from "./console.ts";
import { forgetKept } from "./kept.ts";
import { keys, roots } from "./keys.ts";
import { ProblemError } from "./problem.ts";

/** Returns null when unauthenticated so the app renders the sign-in gate instead of an error. */
export const meQuery = queryOptions({
  queryKey: keys.me,
  queryFn: async ({ signal }): Promise<Schemas["Me"] | null> => {
    try {
      return await read(api.GET("/v1/me", { signal }));
    } catch (error) {
      if (error instanceof ProblemError && error.status === 401) return null;
      throw error;
    }
  },
  staleTime: 60_000,
});

export const useSignIn = () => {
  const client = useQueryClient();
  return useAction((login: Schemas["Login"]) => signIn(login.username, login.password), {
    inline: true,
    after: () => {
      forgetConsoles();
      return client.resetQueries();
    },
  });
};

const signIn = (username: string, password: string) =>
  read(api.POST("/v1/auth/login", { body: { username, password } }));

/** Neither bootstrap nor sign-up opens a session; each signs in afterward and refreshes queries. */
const useWayIn = <V extends { readonly username: string; readonly password: string }, D>(
  create: (input: V) => Promise<D>,
  onDone: (made: D) => void | Promise<void>,
) => {
  const client = useQueryClient();
  return useAction(
    async (input: V) => {
      const made = await create(input);
      await signIn(input.username, input.password);
      return made;
    },
    {
      inline: true,
      after: async (made) => {
        await onDone(made);
        forgetConsoles();
        await client.resetQueries();
      },
    },
  );
};

export const useBootstrap = (onDone: (made: Schemas["Bootstrapped"]) => void) =>
  useWayIn(
    (setup: Schemas["Bootstrap"]) => read(api.POST("/v1/auth/bootstrap", { body: setup })),
    onDone,
  );

export const inviteQuery = (code: string) =>
  queryOptions({
    queryKey: keys.invite(code),
    queryFn: ({ signal }) =>
      read(api.GET("/v1/invites/preview", { params: { query: { code } }, signal })),
    retry: false,
  });

export const useSignUp = (onDone: (made: Schemas["Membership"]) => Promise<void>) =>
  useWayIn(
    (signUp: Schemas["InviteSignUp"]) => read(api.POST("/v1/invites/accept", { body: signUp })),
    onDone,
  );

export const useAcceptInvite = () =>
  useAction((code: string) => read(api.POST("/v1/me/invites/accept", { body: { code } })), {
    inline: true,
    success: "Invite accepted",
    invalidates: () => [roots.orgs, keys.me],
  });

export const useSignOut = () => {
  const client = useQueryClient();
  return useAction(() => send(api.POST("/v1/auth/logout")), {
    after: () => {
      client.setQueryData(keys.me, null);
      forgetConsoles();
      forgetKept();
      client.removeQueries({ predicate: (query) => query.queryKey[0] !== keys.me[0] });
    },
  });
};

export const sessionsQuery = queryOptions({
  queryKey: keys.sessions,
  queryFn: ({ signal }) => read(api.GET("/v1/me/sessions", { signal })),
});

export const useRevokeSession = () =>
  useAction(
    (sessionId: string) =>
      send(
        api.DELETE("/v1/me/sessions/{sessionId}", {
          params: { path: { sessionId } },
        }),
      ),
    { success: "Session signed out", invalidates: () => [keys.sessions] },
  );

export const tokensQuery = queryOptions({
  queryKey: keys.tokens,
  queryFn: ({ signal }) => read(api.GET("/v1/me/tokens", { signal })),
});

export const useMintToken = () =>
  useAction((mint: Schemas["TokenMint"]) => send(api.POST("/v1/me/tokens", { body: mint })), {
    inline: true,
    invalidates: () => [keys.tokens],
  });

/** Updating grants invalidates the token's existing session allowances. */
export const useUpdateToken = () =>
  useAction(
    ({ tokenId, update }: { readonly tokenId: string; readonly update: Schemas["TokenUpdate"] }) =>
      send(api.PATCH("/v1/me/tokens/{tokenId}", { params: { path: { tokenId } }, body: update })),
    { inline: true, success: "Token saved", invalidates: () => [keys.tokens, keys.allowances] },
  );

export const useRevokeToken = () =>
  useAction(
    (tokenId: string) =>
      send(api.DELETE("/v1/me/tokens/{tokenId}", { params: { path: { tokenId } } })),
    { inline: true, success: "Token revoked", invalidates: () => [keys.tokens, keys.allowances] },
  );

export const requestsQuery = queryOptions({
  queryKey: keys.requests,
  queryFn: ({ signal }) => read(api.GET("/v1/me/requests", { signal })),
});

export const allowancesQuery = queryOptions({
  queryKey: keys.allowances,
  queryFn: ({ signal }) => read(api.GET("/v1/me/allowances", { signal })),
});

/** `decided` runs once the node recorded the answer, even after the request's card left the page. */
export const useDecideRequest = (decided: (decision: Schemas["RequestDecision"]) => void) =>
  useAction(
    ({
      requestId,
      decision,
    }: {
      readonly requestId: string;
      readonly decision: Schemas["RequestDecision"];
    }) =>
      read(
        api.POST("/v1/requests/{requestId}/decisions", {
          params: { path: { requestId } },
          body: { decision },
        }),
      ),
    {
      detail: true,
      leave: (_data, { decision }) => decided(decision),
      invalidates: () => [keys.requests, keys.allowances],
    },
  );

export const rolesQuery = (org: string) =>
  queryOptions({
    queryKey: keys.roles(org),
    queryFn: ({ signal }) =>
      read(api.GET("/v1/orgs/{orgId}/roles", { params: { path: { orgId: org } }, signal })),
  });
