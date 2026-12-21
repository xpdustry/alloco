import type { Schemas } from "../api/client.ts";

export const ADA: Schemas["Me"] = {
  cursor: "c1",
  person: { id: "per_01kbx6z1yq8wqz3y3m2v9n4t5f", username: "ada" },
  sessionId: "ses_01kbx6z1yq8wqz3y3m2v9n4t5g",
  tokenId: null,
  followsOwner: false,
  node: [],
};

export const PHINNER: Schemas["Me"] = {
  cursor: "c1",
  person: { id: "per_01m83gn9e8ef7bz15dxksj99sv", username: "phinner" },
  sessionId: null,
  tokenId: null,
  followsOwner: false,
  node: [],
};

type Unit = Schemas["Unit"];

/** A fresh unit per call. Pass config: {} for a readable but empty configuration. */
export const testUnit = ({
  runtime,
  config = null,
  ...unit
}: Pick<Unit, "name"> &
  Partial<Omit<Unit, "runtime" | "config">> & {
    readonly runtime?: Partial<Unit["runtime"]>;
    readonly config?: Partial<NonNullable<Unit["config"]>> | null;
  }): Unit => ({
  id: "unt_1",
  projectId: "prj_1",
  kind: "game",
  recipeId: null,
  bridgeIp: "10.42.1.2",
  limits: { cpuMillis: 1000, memoryMiB: 1024, pidsLimit: 512 },
  wantedState: "running",
  observedState: "running",
  runtime: {
    cause: null,
    runId: null,
    observedAt: null,
    startedAt: null,
    ready: false,
    readyAt: null,
    readinessProbe: null,
    ...runtime,
  },
  setup: null,
  config:
    config === null
      ? null
      : {
          process: null,
          pinnedRecipeRevisionId: null,
          mounts: [],
          pendingRestart: false,
          pendingRestartReasons: [],
          restartNotes: [],
          ...config,
        },
  startsAfter: [],
  revision: 1,
  createdAt: "2026-11-23T00:00:00Z",
  ...unit,
});

/** A project named as its ID, with its servers read, as `useOrgUnits` gives it. */
export const projectRow = (id: string, units: ReadonlyArray<Unit>) => ({
  project: {
    id,
    organisationId: "org_1",
    name: id,
    subnet: "10.42.1.0/24",
    revision: 1,
    createdAt: "2026-11-23T00:00:00Z",
  } satisfies Schemas["Project"],
  units,
  read: { state: "loaded", data: units } as const,
});

const kindOf = (scope: string): Schemas["MembershipPlace"]["kind"] => {
  if (scope === "node") return "node";
  if (scope.startsWith("org:")) return "org";
  return scope.startsWith("project:") ? "project" : "unit";
};

/**
 * A place as a list of members names it: `path` from its organisation in, and the IDs of what
 * holds it, which an organisation or a project also takes from its own scope.
 */
export const listedPlace = (
  scope: string,
  path: ReadonlyArray<string>,
  holders: { readonly org?: string; readonly project?: string } = {},
): Schemas["MembershipPlace"] => ({
  scope,
  kind: kindOf(scope),
  orgId: holders.org ?? (scope.startsWith("org:") ? scope.slice("org:".length) : null),
  projectId:
    holders.project ?? (scope.startsWith("project:") ? scope.slice("project:".length) : null),
  path: [...path],
});
