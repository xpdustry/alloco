import { describe, expect, it } from "vitest";

import { recipeProfileOf } from "../projects/recipeFacts.ts";
import { resourcesOf } from "./catalogue.ts";

describe("recipe overview", () => {
  it("uses the wizard's defaults and totals every new volume", () => {
    const info = recipeProfileOf(`volumes:
  - {name: saves, target: /data}
  - {name: game, target: /srv, sizeGiB: 6}
wipe: [{volume: game, path: bin/server.jar}]`);
    expect(resourcesOf(info)).toEqual({
      cpu: "1 core",
      memory: "1 GiB",
      processes: "512",
      disk: "16 GiB",
    });
    expect(info.wipe).toEqual(["/srv/bin/server.jar"]);
    expect(info.console).toBe(false);
  });

  it("distinguishes inherited steps from explicitly empty phases", () => {
    const info = recipeProfileOf(`runtime: {console: true}
limits: {cpuMillis: 1500, memoryMiB: 256}
install:
  - name: Fetch
    github_release: {repo: Example/Game}
  - steamcmd: {appId: 123}
  - shell: {script: echo private}
update: []
`);
    expect(info.console).toBe(true);
    expect(resourcesOf(info)).toMatchObject({ cpu: "1.5 cores", memory: "256 MiB" });
    expect(info.steps.install).toEqual([
      { name: "Fetch", source: "Example/Game@latest" },
      { name: null, source: "SteamCMD 123" },
      { name: null, source: "Shell" },
    ]);
    expect(info.steps.reinstall).toBe(info.steps.install);
    expect(info.steps.update).toEqual([]);
  });
});
