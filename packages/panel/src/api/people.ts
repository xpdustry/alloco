import { queryOptions } from "@tanstack/react-query";

import { api, read, send, useAction, type Schemas } from "./client.ts";
import { keys, roots } from "./keys.ts";

export const peopleQuery = queryOptions({
  queryKey: keys.people,
  queryFn: ({ signal }) => read(api.GET("/v1/people", { signal })),
});

export const useCreatePerson = () =>
  useAction((person: Schemas["PersonCreate"]) => read(api.POST("/v1/people", { body: person })), {
    inline: true,
    success: "Person added",
    invalidates: () => [roots.people],
  });

export const useUpdatePerson = () =>
  useAction(
    ({ person, update }: { readonly person: string; readonly update: Schemas["PersonUpdate"] }) =>
      read(
        api.PATCH("/v1/people/{personId}", {
          params: { path: { personId: person } },
          body: update,
        }),
      ),
    { inline: true, success: "Person updated", invalidates: () => [roots.people, keys.me] },
  );

export const useResetPassword = () =>
  useAction(
    ({ person, password }: { readonly person: string; readonly password: string }) =>
      send(
        api.POST("/v1/people/{personId}/reset-password", {
          params: { path: { personId: person } },
          body: { password },
        }),
      ),
    { inline: true, success: "Password reset", invalidates: () => [roots.people] },
  );

export const useRevokePersonSessions = () =>
  useAction(
    (person: string) =>
      send(
        api.DELETE("/v1/people/{personId}/sessions", {
          params: { path: { personId: person } },
        }),
      ),
    { inline: true, success: "Signed out of all sessions", invalidates: () => [roots.people] },
  );
