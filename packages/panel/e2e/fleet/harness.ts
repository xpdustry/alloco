import { IdSuffix } from "@alloco/contract";
import { expect } from "@playwright/test";

import { watched } from "../harness.ts";
import { fleetNodeOf } from "../nodes.ts";
import { type Call, type Session, signIn } from "../session.ts";
import { createServer, type Recipe, type Server, serversOf } from "./servers.ts";

interface PlacedServer extends Server {
  readonly path: string;
  readonly projectPath: string;
}

const placed = (server: Server): PlacedServer => ({
  ...server,
  path: `/servers/${IdSuffix.linkCodeOf(server.id)}`,
  projectPath: `/projects/${IdSuffix.linkCodeOf(server.projectId)}`,
});

export interface FleetNode {
  readonly url: string;
  readonly session: Session["state"];
  readonly unit: (name: string) => Promise<PlacedServer>;
  readonly call: Call;
  readonly create: (name: string) => Promise<PlacedServer>;
  readonly createFromGit: (name: string) => Promise<PlacedServer>;
  readonly ended: (operationId: string | null) => Promise<string>;
}

const buildNode = ({ url, call, state }: Session): FleetNode => {
  const unit = async (name: string) => {
    const { units } = await serversOf(call);
    const found = units.find((each) => each.name === name);
    if (found === undefined) throw new Error(`The fleet does not have a server ${name}`);
    return placed(found);
  };
  const ended = async (operationId: string | null) => {
    let state = "done";
    if (operationId === null) return state;
    await expect
      .poll(
        async () => {
          const { operation } = await call<{
            operation: { state: string; finishedAt: string | null };
          }>("GET", `/api/operations/${operationId}`);
          ({ state } = operation);
          return operation.finishedAt;
        },
        { timeout: 15_000 },
      )
      .not.toBeNull();
    return state;
  };
  const create = async (name: string) => {
    const [{ projectId }, { recipes }] = await Promise.all([
      unit("survival-eu"),
      call<{ recipes: ReadonlyArray<Recipe> }>("GET", "/api/recipes"),
    ]);
    const ask = { projectId, name, slug: "mindustry", start: false };
    const { unit: made, operationId } = await createServer(call, recipes, ask);
    expect(await ended(operationId)).toBe("done");
    return placed(made);
  };
  const createFromGit = async (name: string) => {
    const { projectId } = await unit("survival-eu");
    const build = await call<{ buildId: string; operationId: string }>(
      "POST",
      `/api/projects/${projectId}/builds`,
      { repository: "https://github.com/acme/web", ref: "main", args: { MODE: { value: "fast" } } },
    );
    expect(await ended(build.operationId)).toBe("done");
    const { unit: made, operationId } = await call<{ unit: Server; operationId: string | null }>(
      "POST",
      `/api/projects/${projectId}/units`,
      {
        name,
        kind: "app",
        process: { buildId: build.buildId },
        limits: { cpuMillis: 100, memoryMiB: 64, pidsLimit: 64 },
        start: true,
      },
    );
    expect(await ended(operationId)).toBe("done");
    return placed(made);
  };
  return { url, session: state, call, unit, create, createFromGit, ended };
};

export const test = watched.extend<object, { node: FleetNode }>({
  node: [
    async ({ playwright }, use, { parallelIndex }) => {
      const session = await signIn(playwright.request, fleetNodeOf(parallelIndex).url);
      try {
        await use(buildNode(session));
      } finally {
        await session.api.dispose();
      }
    },
    { scope: "worker" },
  ],
  baseURL: async ({ node }, use) => use(node.url),
  storageState: async ({ node }, use) => use(node.session),
});
