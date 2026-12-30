import { request } from "@playwright/test";

import { fleetNodeOf, WORKERS } from "../nodes.ts";
import { signIn } from "../session.ts";
import { createServer, type Recipe, serversOf } from "./servers.ts";

const ADDED = {
  "Anuke Fans": { mindustry: ["survival-eu", "pvp-us"], "map-lab": ["sandbox"] },
  "Wool Works": { minecraft: ["lobby", "creative"], proxies: ["edge-1", "edge-2"] },
  "Night Shift": { games: ["terraria-hard", "terraria-event", "palworld"] },
} as const satisfies Record<string, Record<string, ReadonlyArray<string>>>;

const RECIPES: Readonly<Record<string, string>> = {
  lobby: "paper",
  creative: "paper",
  "edge-1": "velocity",
  "edge-2": "velocity",
  "terraria-hard": "terraria",
  "terraria-event": "terraria",
  palworld: "palworld",
};

const UNLIMITED = { cpuMillis: null, memoryMiB: null, diskMiB: null };

const STOPPED = new Set(["sandbox", "edge-2", "palworld"]);

const seedFleet = async (url: string) => {
  const { api, call } = await signIn(request, url);
  const { recipes } = await call<{ recipes: ReadonlyArray<Recipe> }>("GET", "/api/recipes");
  for (const [name, projects] of Object.entries(ADDED)) {
    const org = await call<{ readonly id: string }>("POST", "/api/orgs", {
      name,
      budget: UNLIMITED,
    });
    for (const [title, units] of Object.entries(projects)) {
      const project = await call<{ readonly id: string }>("POST", `/api/orgs/${org.id}/projects`, {
        name: title,
      });
      for (const unit of units) {
        await createServer(call, recipes, {
          projectId: project.id,
          name: unit,
          slug: RECIPES[unit] ?? "mindustry",
          start: !STOPPED.has(unit),
        });
      }
    }
  }
  const seeded = await serversOf(call);
  await api.dispose();
  return seeded;
};

export default async () => {
  await Promise.all(
    Array.from({ length: WORKERS }, async (_, index) => {
      const { organisations, projects, units } = await seedFleet(fleetNodeOf(index).url);
      const counts = [organisations.length, projects.length, units.length].join("/");
      if (counts !== "4/14/42") throw new Error(`Seeded ${counts}, not 4/14/42`);
    }),
  );
};
