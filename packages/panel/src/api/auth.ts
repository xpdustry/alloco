import { hashKey, queryOptions, useQueryClient, type QueryClient } from "@tanstack/react-query";

import { api, read, readQuery, send, useAction, type Schemas } from "./client.ts";
import { forgetConsoles } from "./console.ts";
import { forgetKept } from "./kept.ts";
import { keys, roots } from "./keys.ts";
import { ProblemError } from "./problem.ts";
import { showAs } from "./viewing.ts";

type Me = Schemas["Me"];

/** Who the node answers, and whose session asks: one changes without the other as a view starts. */
export const eyesOf = (me: Me) => `${me.person.id} ${me.viewing?.by.id ?? ""}`;

/**
 * Takes in who the session sees the node as. Once that changes, here or in another tab, nothing
 * read as the one before is kept: the next screen starts from what this one may see.
 */
const settleMe = (client: QueryClient, me: Me | null) => {
  const before = client.getQueryData<Me | null>(keys.me) ?? null;
  if (before !== null && (me === null || eyesOf(me) !== eyesOf(before))) {
    forgetConsoles();
    client.removeQueries({ predicate: (query) => query.queryHash !== hashKey(keys.me) });
  }
  showAs(me);
  return me;
};

/** Returns null when unauthenticated so the app renders the sign-in gate instead of an error. */
export const meQuery = queryOptions({
  queryKey: keys.me,
  queryFn: async ({ client, signal }): Promise<Me | null> => {
    try {
      const me = await read(api.GET("/v1/me", { signal }));
      // A newer read replaced this one: the tab shows what that one says.
      signal.throwIfAborted();
      return settleMe(client, me);
    } catch (error) {
      if (error instanceof ProblemError && error.status === 401) return settleMe(client, null);
      throw error;
    }
  },
  staleTime: 60_000,
});

/**
 * Closes the panel until this tab knows whose eyes it has now. Kept open, its pages would go on
 * asking as the last person, and be refused.
 */
export const reopen = async (client: QueryClient) => {
  const opened = client.resetQueries({ queryKey: keys.me, exact: true });
  forgetConsoles();
  client.removeQueries({ predicate: (query) => query.queryHash !== hashKey(keys.me) });
  await opened;
};

/** How often to ask again past the hour, should this device's clock run ahead of the node's. */
const PAST_END_MS = 15_000;

/** Asks again as a view runs out: the node ends it by the clock and tells no one. */
export const untilViewEnds = (me: Me | null | undefined): number | false =>
  me?.viewing ? Math.max(Date.parse(me.viewing.until) - Date.now(), PAST_END_MS) : false;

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
      client.setQueryData(keys.me, settleMe(client, null));
      forgetConsoles();
      forgetKept();
      client.removeQueries({ predicate: (query) => query.queryKey[0] !== keys.me[0] });
    },
  });
};

export const sessionsQuery = readQuery(keys.sessions, (signal) =>
  api.GET("/v1/me/sessions", { signal }),
);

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

export const tokensQuery = readQuery(keys.tokens, (signal) => api.GET("/v1/me/tokens", { signal }));

export const useMintToken = () =>
  useAction((mint: Schemas["TokenMint"]) => send(api.POST("/v1/me/tokens", { body: mint })), {
    inline: true,
    invalidates: () => [keys.tokens],
  });

export const useUpdateToken = () =>
  useAction(
    ({ tokenId, update }: { readonly tokenId: string; readonly update: Schemas["TokenUpdate"] }) =>
      send(api.PATCH("/v1/me/tokens/{tokenId}", { params: { path: { tokenId } }, body: update })),
    // A check on a token tells what it holds already from what is added to it.
    { inline: true, invalidates: () => [keys.tokens, roots.checks] },
  );

export const useRevokeToken = () =>
  useAction(
    (tokenId: string) =>
      send(api.DELETE("/v1/me/tokens/{tokenId}", { params: { path: { tokenId } } })),
    { inline: true, success: "Token revoked", invalidates: () => [keys.tokens] },
  );

/** Reads what shows `code`; nothing is granted by looking. */
export const usePreviewPairing = () =>
  useAction((code: string) => read(api.POST("/v1/me/pairings/preview", { body: { code } })), {
    inline: true,
  });

/** Mints the token for the CLI showing the code. Its secret goes to that CLI, never here. */
export const useApprovePairing = () =>
  useAction(
    (approval: Schemas["PairingApproval"]) =>
      read(api.POST("/v1/me/pairings/approve", { body: approval })),
    { inline: true, invalidates: () => [keys.tokens] },
  );

export const useDenyPairing = () =>
  useAction((code: string) => send(api.POST("/v1/me/pairings/deny", { body: { code } })), {
    inline: true,
    success: "Request denied",
  });

/** An organisation's roles, or with `"node"` the node's own. */
export const rolesQuery = (home: string) =>
  readQuery(keys.roles(home), (signal) =>
    home === "node"
      ? api.GET("/v1/node/roles", { signal })
      : api.GET("/v1/orgs/{orgId}/roles", { params: { path: { orgId: home } }, signal }),
  );
