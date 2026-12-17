import { useQuery } from "@tanstack/react-query";

import type { Schemas } from "../api/client.ts";
import { ProblemError } from "../api/problem.ts";
import { answered, remoteOf } from "../api/remote.ts";
import { variablesQuery, type VariableOwner } from "../api/variables.ts";

const NO_OWNER: VariableOwner = { kind: "project", id: "" };

export const NO_VARIABLES: ReadonlyArray<Schemas["Variable"]> = [];

const hidden = (error: unknown) =>
  error instanceof ProblemError && (error.status === 403 || error.status === 404);

export const useInherited = (owner: VariableOwner, project: string | undefined) => {
  const parent: VariableOwner =
    owner.kind === "unit" && project !== undefined ? { kind: "project", id: project } : NO_OWNER;
  const enabled = parent.id !== "";
  const query = useQuery({ ...variablesQuery(parent), enabled });
  const read = remoteOf(query, (data) => data.variables);

  return {
    owner: parent,
    loading: enabled && read.state === "loading",
    variables: enabled && !hidden(query.error) && answered(read) ? read.data : NO_VARIABLES,
    failure: enabled && read.state === "failed" && !hidden(read.error) ? read : null,
  };
};
