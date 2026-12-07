import { queryOptions } from "@tanstack/react-query";

import { api, read, useAction, type Schemas } from "./client.ts";
import { roots } from "./keys.ts";
import type { SeenRevision } from "./seen.ts";

export type VariableOwner =
  | { readonly kind: "project"; readonly id: string }
  | { readonly kind: "unit"; readonly id: string };

/** Keyed under roots.units so SSE variable updates invalidate this query (api/events.ts). */
const variablesKey = (owner: VariableOwner) => [...roots.units, "variables", owner.kind, owner.id];

export const VARIABLE_KEY = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/u;

const listOf = (owner: VariableOwner, signal: AbortSignal) =>
  owner.kind === "project"
    ? read(
        api.GET("/v1/projects/{projectId}/variables", {
          params: { path: { projectId: owner.id } },
          signal,
        }),
      )
    : read(
        api.GET("/v1/units/{unitId}/variables", { params: { path: { unitId: owner.id } }, signal }),
      );

export const variablesQuery = (owner: VariableOwner) =>
  queryOptions({
    queryKey: variablesKey(owner),
    queryFn: ({ signal }) => listOf(owner, signal),
  });

type WireEdit = Schemas["VariableEdit"];

type VariableEdit =
  | Extract<WireEdit, { readonly op: "keep" }>
  | (Omit<Extract<WireEdit, { readonly op: "set" }>, "revision"> & {
      readonly revision: SeenRevision | null;
    })
  | (Omit<Extract<WireEdit, { readonly op: "remove" }>, "revision"> & {
      readonly revision: SeenRevision;
    });

const editOf = (owner: VariableOwner, edits: Schemas["VariableEdits"]) =>
  owner.kind === "project"
    ? read(
        api.POST("/v1/projects/{projectId}/variables", {
          params: { path: { projectId: owner.id } },
          body: edits,
        }),
      )
    : read(
        api.POST("/v1/units/{unitId}/variables", {
          params: { path: { unitId: owner.id } },
          body: edits,
        }),
      );

export const useEditVariables = (owner: VariableOwner, success: string, inline = true) =>
  useAction((edits: ReadonlyArray<VariableEdit>) => editOf(owner, { edits: [...edits] }), {
    inline,
    success,
    invalidates: () => [variablesKey(owner)],
  });

/** Fetches secret plaintext directly without TanStack Query so the secret never enters a shared cache. */
export const revealSecret = async (owner: VariableOwner, key: string): Promise<string> => {
  const revealed =
    owner.kind === "project"
      ? await read(
          api.POST("/v1/projects/{projectId}/variables/{key}/reveal", {
            params: { path: { projectId: owner.id, key } },
          }),
        )
      : await read(
          api.POST("/v1/units/{unitId}/variables/{key}/reveal", {
            params: { path: { unitId: owner.id, key } },
          }),
        );
  return revealed.value;
};
