import { Bytes } from "@alloco/contract/pure";
import { describe, expect, it } from "vitest";

import { presetOf, randomSecret } from "./AppPresets.ts";
import {
  draftFrom,
  EMPTY,
  createOf,
  ownerWarning,
  reachableStep,
  STEPS,
  stepProblem,
  stepsOf,
  storedOf,
  withBuild,
  withPreset,
  withRecipe,
  withImage,
  newMount,
  type Draft,
  type MountDraft,
} from "./newServerDraft.ts";
import { budgetOf, summaryOf } from "./newServerSummary.ts";
import { recipeFactsOf, recipeHintOf, recipeOwnerOf } from "./recipeFacts.ts";

const NO_PORTS = { ranges: [], claims: [] };

/** A row mounting one of the project's volumes. */
const existing = (volume: string, target: string): MountDraft => ({
  ...newMount(target),
  mode: "existing",
  volume,
});
const app: Draft = { ...EMPTY, name: " web ", image: " ghcr.io/acme/web:1 " };

describe("a new server's create request", () => {
  it("runs an app as its image's user by default, with no mount or port", () => {
    expect(createOf(app, NO_PORTS)).toEqual({
      name: "web",
      kind: "app",
      limits: { cpuMillis: 1000, memoryMiB: 1024, pidsLimit: 512 },
      start: true,
      process: { image: "ghcr.io/acme/web:1" },
    });
  });

  it("runs an app as the uid typed, for its gid too", () => {
    expect(createOf({ ...app, user: "1001" }, NO_PORTS)).toMatchObject({
      process: { image: "ghcr.io/acme/web:1", user: { uid: 1001, gid: 1001 } },
    });
    expect(createOf({ ...app, user: "-1" }, NO_PORTS)).toBe(
      "Run as a whole UID (0 or higher), or UID:GID.",
    );
  });

  it("adds back the capabilities ticked and sizes /dev/shm within memory", () => {
    expect(
      createOf({ ...app, user: "0", capAdd: ["SETGID", "CHOWN"], shmMiB: "256" }, NO_PORTS),
    ).toMatchObject({
      process: { user: { uid: 0, gid: 0 }, capAdd: ["CHOWN", "SETGID"], shmSizeBytes: 256 << 20 },
    });
    expect(createOf({ ...app, shmMiB: "2048" }, NO_PORTS)).toBe(
      "Shared memory (/dev/shm) can be at most the memory limit, 1024 MiB.",
    );
  });

  it("checks /dev/shm against the memory picked on Resources, not on Basics", () => {
    const resources = STEPS.findIndex((step) => step.id === "resources");
    const large = { ...app, shmMiB: "1536" };
    expect(stepProblem("basics", large, NO_PORTS)).toBeNull();
    expect(stepProblem("resources", large, NO_PORTS)).toMatch(
      /at most the memory limit, 1024 MiB/u,
    );
    expect(reachableStep(large, NO_PORTS)).toBe(resources);
    expect(stepProblem("resources", { ...large, memoryGiB: "2" }, NO_PORTS)).toBeNull();

    const shrunk = { ...app, shmMiB: "512", memoryGiB: "0.25" };
    expect(stepProblem("basics", shrunk, NO_PORTS)).toBeNull();
    expect(reachableStep(shrunk, NO_PORTS)).toBe(resources);
    expect(stepProblem("basics", { ...app, shmMiB: "1.5" }, NO_PORTS)).toMatch(/whole number/u);
  });

  it("mounts every volume, new ones with their disk limit, and expands Both into TCP and UDP", () => {
    const draft: Draft = {
      ...app,
      source: "recipe",
      recipe: "rrv_1",
      mounts: [newMount("/srv/", "data", 2), existing("vol_2", "/backups")],
      ports: [{ container: "25565", protocol: "both", exposure: "public", host: "25565" }],
    };
    const body = createOf(draft, { ranges: [{ fromPort: 25565, toPort: 25570 }], claims: [] });
    expect(body).toMatchObject({
      recipeRevisionId: "rrv_1",
      mounts: [
        { create: { name: "web_data", capBytes: 2 * Bytes.GiB }, target: "/srv" },
        { volumeId: "vol_2", target: "/backups" },
      ],
      ports: [
        { containerPort: 25565, protocol: "tcp", hostPort: 25565 },
        { containerPort: 25565, protocol: "udp", hostPort: 25565 },
      ],
    });
    expect(body).not.toHaveProperty("process");
  });

  it("sends entrypoint, working directory, console, scratch paths and start order", () => {
    const draft: Draft = {
      ...app,
      entrypoint: "/bin/sh\n-c",
      command: "exec web",
      workingDir: " /srv ",
      console: true,
      tmpfs: ["/var/cache/nginx", "", "/run/app"],
      startsAfter: ["unt_db"],
    };
    expect(createOf(draft, NO_PORTS)).toMatchObject({
      process: {
        image: "ghcr.io/acme/web:1",
        entrypoint: ["/bin/sh", "-c"],
        cmd: ["exec web"],
        workingDir: "/srv",
        console: true,
        tmpfs: [{ path: "/var/cache/nginx" }, { path: "/run/app" }],
      },
      startsAfter: ["unt_db"],
    });
  });

  it("sends a saved build back to Source once its image is no longer available", () => {
    const draft = withBuild(EMPTY, { id: "bld_1", repository: "https://github.com/acme/web.git" });
    const removed = { ...NO_PORTS, deployable: ["bld_2"] };
    expect(reachableStep(draft, removed)).toBe(0);
    expect(createOf(draft, removed)).toBe("This build is unavailable. Choose another source.");
    expect(createOf(draft, { ...NO_PORTS, deployable: ["bld_1"] })).toMatchObject({
      process: { buildId: "bld_1" },
    });
  });

  it("masks secret install switches and lists each dependency separately in Review", () => {
    const facts = recipeFactsOf("variables:\n  SWITCH: { type: boolean, secret: true }");
    const rows = summaryOf(
      {
        ...withRecipe(EMPTY, "rrv_1", facts, NO_PORTS),
        values: { SWITCH: "true" },
        startsAfter: ["unt_1", "unt_2"],
      },
      {
        recipe: "Test",
        build: undefined,
        names: new Map([
          ["unt_1", "game / db"],
          ["unt_2", "site / db"],
        ]),
        variables: facts.variables,
        installs: false,
      },
    );
    expect(rows).toContainEqual(expect.objectContaining({ label: "SWITCH", value: "(secret)" }));
    expect(rows).toContainEqual({ label: "Wait for", mono: false, value: "game / db\nsite / db" });
  });

  it("runs a Git build's image, never an image name", () => {
    const draft = withBuild(EMPTY, { id: "bld_1", repository: "https://github.com/acme/web.git" });
    expect(createOf(draft, NO_PORTS)).toMatchObject({ name: "web", process: { buildId: "bld_1" } });
    expect(createOf(draft, NO_PORTS)).not.toHaveProperty("process.image");
  });
});

describe("a volume's owner", () => {
  it("is the recipe's uid and gid, distinct and in either order", () => {
    expect(recipeOwnerOf("runtime:\n  image: x\n  user: { uid: 1000, gid: 1000 }\n")).toEqual({
      uid: 1000,
      gid: 1000,
    });
    expect(
      recipeOwnerOf(
        "runtime:\n  user:\n    gid: 2000\n    uid: 1000\n  image: x\nvolumes:\n  - shareGroup: { name: mc, gid: 5000 }\n",
      ),
    ).toEqual({ uid: 1000, gid: 2000 });
    expect(recipeOwnerOf("runtime:\n  image: x\n")).toBeNull();
  });

  it("warns when it differs from the server's, once both are known", () => {
    const volume = { ownerUid: 1000, ownerGid: 1000, shareGroupGid: null };
    const owner = { uid: 1000, gid: 2000 };
    expect(ownerWarning(volume, owner)).toContain("runs as 1000:2000");
    expect(ownerWarning({ ...volume, ownerGid: 2000 }, owner)).toBeUndefined();
    expect(ownerWarning({ ...volume, shareGroupGid: 5000 }, owner)).toBeUndefined();
    expect(ownerWarning(volume, null)).toBeUndefined();
  });
});

const PAPER = `# A Paper server.
slug: paper
runtime:
  image: eclipse-temurin:25-jre
  user: { uid: 1000, gid: 1000 }
limits: { cpuMillis: 2000, memoryMiB: 4096 }
ports:
  - { name: game, containerPort: 25565 }
volumes:
  - { name: data, target: /data }
variables:
  MC_VERSION:
    description: >-
      The Minecraft version,
      such as 26.3.
    default: "26.3"
  ACCEPT_EULA:
    description: Accept the EULA.
    type: boolean
    required: true # asked for on install
  RCON_PASSWORD: { secret: true, required: true }
install:
  - { name: Accept the EULA, shell: { script: "echo eula=true > eula.txt" } }
`;

const MINDUSTRY_PORTS = `ports:
  - { name: game, containerPort: 6567, protocol: tcp }
  - { name: game-udp, containerPort: 6567, protocol: udp }
  - { name: admin, containerPort: 6859 }
`;

describe("a recipe's YAML", () => {
  it("reads variables, volumes, ports and limits", () => {
    const facts = recipeFactsOf(PAPER);
    expect(facts.variables).toEqual([
      {
        key: "MC_VERSION",
        description: "The Minecraft version, such as 26.3.",
        defaultValue: "26.3",
        required: false,
        secret: false,
        generated: false,
        type: "string",
        min: undefined,
        max: undefined,
        options: undefined,
      },
      {
        key: "ACCEPT_EULA",
        description: "Accept the EULA.",
        defaultValue: null,
        required: true,
        secret: false,
        generated: false,
        type: "boolean",
        min: undefined,
        max: undefined,
        options: undefined,
      },
      {
        key: "RCON_PASSWORD",
        description: "",
        defaultValue: null,
        required: true,
        secret: true,
        generated: false,
        type: "string",
        min: undefined,
        max: undefined,
        options: undefined,
      },
    ]);
    expect(facts.volumes).toEqual([{ name: "data", target: "/data", sizeGiB: 10 }]);
    expect(facts.ports).toEqual([
      { name: "game", containerPort: 25565, protocol: "tcp", exposure: "public" },
    ]);
    expect(facts.limits).toEqual({ cpuMillis: 2000, memoryMiB: 4096, pidsLimit: null });
    expect(facts.installs).toBe(true);
  });

  it("uses the recipe's process limit, capped like the node, and resets it on a switch", () => {
    const limits = (count: number) => recipeFactsOf(`limits: { pidsLimit: ${count} }`);
    const first = withRecipe(EMPTY, "one", limits(768), NO_PORTS);
    expect(first.processes).toBe("768");
    expect(withRecipe(first, "two", limits(8192), NO_PORTS).processes).toBe("4096");
    expect(withRecipe(first, "three", recipeFactsOf(PAPER), NO_PORTS).processes).toBe("512");
    expect(withImage(first).processes).toBe("512");
  });

  it("reads types as declared, never from a description or default", () => {
    const variables = recipeFactsOf(`variables:
  PVP: { description: Set to true to let players fight, default: "false" }
  HARD: { type: boolean, default: "true" }
  SLOTS: { type: integer, min: 1, max: 20, default: "10" }
  MODE: { type: choice, options: [survival, creative] }
  ODD: { type: number }
`).variables;
    expect(variables.map(({ key, type }) => `${key}:${type}`)).toEqual([
      "PVP:string",
      "HARD:boolean",
      "SLOTS:integer",
      "MODE:choice",
      "ODD:string",
    ]);
    expect(variables[2]).toMatchObject({ min: 1, max: 20, defaultValue: "10" });
    expect(variables[3]?.options).toEqual(["survival", "creative"]);
    expect(variables.map(recipeHintOf)).toEqual([
      { type: "Recipe text", description: "Set to true to let players fight" },
      { type: "Recipe true or false", description: null },
      { type: "Recipe whole number, 1 to 20", description: null },
      { type: "Recipe choice", description: null },
      { type: "Recipe text", description: null },
    ]);
  });

  it("reads nothing from YAML the node would refuse", () => {
    const nothing = {
      kind: "game",
      variables: [],
      volumes: [],
      ports: [],
      limits: { cpuMillis: null, memoryMiB: null, pidsLimit: null },
      owner: null,
      installs: false,
      fixed: [],
    };
    expect(recipeFactsOf("slug: [unclosed\n")).toEqual(nothing);
    expect(recipeFactsOf("slug: x\nslug: y\n")).toEqual(nothing);
  });

  it("prefills a game's limits and mounts, then sends only the values changed from their defaults", () => {
    const facts = recipeFactsOf(PAPER);
    const context = { ...NO_PORTS, recipeVariables: facts.variables };
    const draft = withRecipe({ ...EMPTY, name: "mc" }, "rrv_1", facts, NO_PORTS);
    expect(draft).toMatchObject({
      cores: "2",
      memoryGiB: "4",
      recipeSecrets: ["RCON_PASSWORD"],
      mounts: [{ mode: "create", name: null, suffix: "data", target: "/data" }],
    });
    expect(stepProblem("basics", draft, context)).toBe("Tick “Accept the EULA.” to continue.");
    expect(stepProblem("basics", { ...draft, values: { ACCEPT_EULA: "true" } }, context)).toBe(
      "Enter a value for RCON_PASSWORD.",
    );
    const required = { ACCEPT_EULA: "true", RCON_PASSWORD: "pw" };
    expect(stepProblem("basics", { ...draft, values: required }, context)).toBeNull();
    const body = (values: Record<string, string>) => createOf({ ...draft, values }, context);
    expect(body({ ...required, MC_VERSION: "26.3" })).toMatchObject({
      kind: "game",
      recipeRevisionId: "rrv_1",
      values: required,
      limits: { cpuMillis: 2000, memoryMiB: 4096, pidsLimit: 512 },
    });
    expect(body({ ...required, MC_VERSION: "" })).toHaveProperty("values", required);
    expect(body({ ...required, MC_VERSION: "1.21.11" })).toHaveProperty("values", {
      ...required,
      MC_VERSION: "1.21.11",
    });
  });

  it("makes an app of an app recipe, routing its HTTP port and leaving its generated secret empty", () => {
    const facts = recipeFactsOf(`kind: app
ports:
  - { name: sql, containerPort: 5432 }
  - { name: web, containerPort: 8080, http: true }
variables:
  POSTGRES_PASSWORD: { secret: true, generate: { length: 32 } }
`);
    const context = { ...NO_PORTS, recipeVariables: facts.variables, recipeKind: facts.kind };
    const draft = withRecipe({ ...EMPTY, name: "db" }, "rrv_1", facts, NO_PORTS);
    expect(draft.ports.map((port) => [port.container, port.exposure])).toEqual([
      ["5432", "private"],
      ["8080", "http"],
    ]);
    expect(stepProblem("basics", draft, context)).toBeNull();
    expect(createOf(draft, context)).toMatchObject({
      kind: "app",
      recipeRevisionId: "rrv_1",
      ports: [
        { containerPort: 5432, protocol: "tcp" },
        { containerPort: 8080, protocol: "tcp", http: true },
      ],
    });
    const [generated] = facts.variables;
    // An existing server's variable dialog never makes a secret up.
    expect(generated && recipeHintOf(generated)).toEqual({
      type: "Recipe secret",
      description: null,
    });
  });

  it("refuses a boolean holding anything but true or false", () => {
    const facts = recipeFactsOf(PAPER);
    const context = { ...NO_PORTS, recipeVariables: facts.variables };
    const draft = withRecipe({ ...EMPTY, name: "mc" }, "rrv_1", facts, NO_PORTS);
    const values = { ACCEPT_EULA: "yes", RCON_PASSWORD: "pw" };
    expect(stepProblem("basics", { ...draft, values }, context)).toBe(
      "ACCEPT_EULA must be true or false.",
    );
  });

  it("keeps UDP private beside legacy HTTP unless explicitly published", () => {
    const room = { ranges: [{ fromPort: 32000, toPort: 32010 }], claims: [] };
    const paired = (extra: string) =>
      recipeFactsOf(`ports:
  - {name: voice, containerPort: 8000, protocol: udp${extra}}
  - {name: web, containerPort: 8000, http: true}
`);
    const draft = withRecipe(EMPTY, "rrv_1", paired(""), room);
    expect(draft.ports).toEqual([
      { container: "8000", protocol: "udp", exposure: "private", host: "" },
      { container: "8000", protocol: "tcp", exposure: "http", host: "" },
    ]);
    expect(withRecipe(EMPTY, "rrv_1", paired(", exposure: public"), room).ports[0]).toMatchObject({
      protocol: "udp",
      exposure: "public",
      host: "32000",
    });
  });

  it("keeps explicit exposures separate on one number and assigns only public ports", () => {
    const room = { ranges: [{ fromPort: 32000, toPort: 32010 }], claims: [] };
    const facts = recipeFactsOf(`kind: app
ports:
  - {name: web, containerPort: 4000, exposure: http}
  - {name: audio, containerPort: 4000, protocol: udp, exposure: public}
  - {name: admin, containerPort: 9000, exposure: private}
`);
    const draft = withRecipe({ ...EMPTY, name: "media" }, "rrv_1", facts, room);
    expect(createOf(draft, { ...room, recipeKind: "app" })).toMatchObject({
      ports: [
        { containerPort: 4000, protocol: "tcp", http: true },
        { containerPort: 4000, protocol: "udp", hostPort: 32000 },
        { containerPort: 9000, protocol: "tcp" },
      ],
    });
    expect(
      withRecipe(
        EMPTY,
        "rrv_1",
        recipeFactsOf("ports: [{name: admin, containerPort: 9000, exposure: private}]"),
        room,
      ).ports,
    ).toEqual([{ container: "9000", protocol: "tcp", exposure: "private", host: "" }]);
  });

  it("publishes each port on the next free public port, both protocols on one", () => {
    const facts = recipeFactsOf(MINDUSTRY_PORTS);
    const room = {
      ranges: [{ fromPort: 30000, toPort: 30010 }],
      claims: [{ hostPort: 30000, protocol: "udp" as const }],
    };
    expect(withRecipe(EMPTY, "rrv_1", facts, room).ports).toEqual([
      { container: "6567", protocol: "both", exposure: "public", host: "30001" },
      { container: "6859", protocol: "tcp", exposure: "public", host: "30000" },
    ]);
  });

  it("opens a game recipe's ports to the internet, and never an app recipe's on its own", () => {
    const room = { ranges: [{ fromPort: 32000, toPort: 32010 }], claims: [] };
    const game = recipeFactsOf("ports:\n  - { name: game, containerPort: 25565 }\n");
    const app = recipeFactsOf(`kind: app
ports:
  - { name: sql, containerPort: 5432 }
  - { name: web, containerPort: 8080, http: true }
`);
    const exposures = (facts: typeof app, ports: typeof room) =>
      withRecipe(EMPTY, "rrv_1", facts, ports).ports.map((port) => [
        port.container,
        port.exposure,
        port.host,
      ]);
    expect(exposures(game, room)).toEqual([["25565", "public", "32000"]]);
    expect(exposures(game, NO_PORTS)).toEqual([["25565", "private", ""]]);
    const appPorts = [
      ["5432", "private", ""],
      ["8080", "http", ""],
    ];
    expect(exposures(app, room)).toEqual(appPorts);
    expect(exposures(app, NO_PORTS)).toEqual(appPorts);
  });

  it("says plainly in Review which port is open to the internet", () => {
    const room = { ranges: [{ fromPort: 32000, toPort: 32010 }], claims: [] };
    const facts = recipeFactsOf("ports:\n  - { name: game, containerPort: 25565 }\n");
    const rows = summaryOf(withRecipe(EMPTY, "rrv_1", facts, room), {
      recipe: "Test",
      build: undefined,
      names: new Map(),
      variables: [],
      installs: false,
    });
    expect(rows).toContainEqual(
      expect.objectContaining({
        label: "Ports",
        value: "25565/tcp, public: open to the internet on port 32000",
      }),
    );
  });

  it("keeps ports private when the organisation has no free public port", () => {
    const facts = recipeFactsOf(MINDUSTRY_PORTS);
    const full = { ranges: [{ fromPort: 30000, toPort: 30000 }], claims: [] };
    expect(withRecipe(EMPTY, "rrv_1", facts, NO_PORTS).ports.map((port) => port.exposure)).toEqual([
      "private",
      "private",
    ]);
    expect(withRecipe(EMPTY, "rrv_1", facts, full).ports).toMatchObject([
      { container: "6567", exposure: "public", host: "30000" },
      { container: "6859", exposure: "private", host: "" },
    ]);
  });

  it("skips resources and network until asked to customize them", () => {
    const game = withRecipe(EMPTY, "rrv_1", recipeFactsOf(PAPER), NO_PORTS);
    const ids = (draft: Draft) => stepsOf(draft).map((step) => step.id);
    expect(ids(game)).toEqual(["source", "basics", "summary"]);
    expect(ids({ ...game, customize: true })).toHaveLength(5);
    expect(ids(app)).toHaveLength(5);
  });

  it("offers only recipes to someone who may run nothing else", () => {
    const only = { ...NO_PORTS, recipesOnly: true, offered: ["rrv_1"] };
    expect(stepProblem("source", app, only)).toBe("Select a recipe.");
    const game = withRecipe(EMPTY, "rrv_1", recipeFactsOf(PAPER), NO_PORTS);
    expect(stepProblem("source", game, only)).toBeNull();
    expect(stepProblem("source", { ...game, recipe: "rrv_gone" }, only)).toBe("Select a recipe.");
  });

  it("holds CPU and memory from creation when the recipe installs, even left stopped", () => {
    const body = {
      name: "mc",
      kind: "game" as const,
      limits: { cpuMillis: 2000, memoryMiB: 4096, pidsLimit: 512 },
      start: false,
    };
    expect(budgetOf(body, false)).toMatchObject({ cpuMillis: 0, memoryBytes: 0 });
    expect(budgetOf(body, true)).toMatchObject({ cpuMillis: 2000, memoryBytes: 4096 * Bytes.MiB });
  });
});

describe("a preset's secrets", () => {
  it("are generated, and keep a name already typed", () => {
    const grafana = presetOf("grafana");
    if (grafana === undefined) throw new Error("No Grafana preset.");
    const draft = withPreset({ ...EMPTY, name: "charts" }, grafana);
    expect(draft.name).toBe("charts");
    const password = draft.variables.find((row) => row.key === "GF_SECURITY_ADMIN_PASSWORD");
    expect(password?.secret).toBe(true);
    expect(password?.value).toHaveLength(24);
  });

  it("are sent as secrets beside the preset's volume and ports", () => {
    const grafana = presetOf("grafana");
    if (grafana === undefined) throw new Error("No Grafana preset.");
    expect(createOf(withPreset(EMPTY, grafana), NO_PORTS)).toMatchObject({
      process: { image: "grafana/grafana:12.3.0" },
      mounts: [
        { create: { name: "grafana_data", capBytes: 2 * Bytes.GiB }, target: "/var/lib/grafana" },
      ],
      ports: [{ containerPort: 3000, protocol: "tcp", http: true }],
      variables: expect.arrayContaining([
        { key: "GF_LOG_MODE", kind: "value", value: "console" },
        expect.objectContaining({ key: "GF_SECURITY_ADMIN_PASSWORD", kind: "secret" }),
      ]),
    });
  });

  it("are drawn from a 64-character alphabet", () => {
    expect(randomSecret(64)).toMatch(/^[A-Za-z0-9_-]{64}$/u);
    expect(randomSecret()).not.toBe(randomSecret());
  });
});

describe("a stored draft", () => {
  it("never stores a secret value, and restores the rest", () => {
    const draft: Draft = {
      ...withRecipe({ ...EMPTY, name: "mc" }, "rrv_1", recipeFactsOf(PAPER), NO_PORTS),
      values: { RCON_PASSWORD: "hunter2", ACCEPT_EULA: "true" },
      variables: [
        { key: "MODE", value: "prod", secret: false },
        { key: "TOKEN", value: "hunter2", secret: true },
      ],
    };
    const stored = storedOf(draft);
    expect(JSON.stringify(stored)).not.toContain("hunter2");
    expect(draftFrom(JSON.parse(JSON.stringify(stored)))).toMatchObject({
      values: { ACCEPT_EULA: "true" },
      variables: [
        { key: "MODE", value: "prod", secret: false },
        { key: "TOKEN", value: "", secret: true },
      ],
    });
  });

  it("restores the capabilities it knows and the /dev/shm typed", () => {
    expect(
      draftFrom({ ...EMPTY, capAdd: ["SETUID", "SYS_ADMIN", 7, "CHOWN"], shmMiB: "128" }),
    ).toMatchObject({ capAdd: ["CHOWN", "SETUID"], shmMiB: "128" });
  });
});
