import { Bytes, Catalog, Ids, Ownership } from "@alloco/contract";
import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import type { RecipeFacts } from "../recipes/recipeFacts.ts";
import { APP_PRESETS } from "./appPresets.ts";
import {
  addMount,
  addPort,
  addVariable,
  basicsProblems,
  draftOfKept,
  draftOwner,
  EMPTY_SERVER,
  isModified,
  keptOf,
  limitProblems,
  type MountDraft,
  newVolumeNames,
  reachableStep,
  type ServerContext,
  serverCreateOf,
  type ServerDraft,
  serverSteps,
  stepProblem,
  type VariableDraft,
  variableProblems,
  volumeOwnerWarning,
  withBuild,
  withImage,
  withPreset,
  withRecipe,
} from "./createServerDraft.ts";

const BUILD = Ids.BuildId.make("bld_3rjwbb");
const VOLUME = Ids.VolumeId.make("vol_3rjwbb");
const OTHER_VOLUME = Ids.VolumeId.make("vol_4rjwbb");
const DEPENDENCY = Ids.UnitId.make("unt_3rjwbb");
const REVISION = Ids.RecipeRevisionId.make("rcv_3rjwbb");
const RECIPE = Ids.RecipeId.make("rcp_3rjwbb");
const createdAt = DateTime.makeUnsafe("2026-12-01T12:00:00Z");

const recipe = Catalog.Recipe.make({
  id: RECIPE,
  slug: "arena",
  name: "Arena",
  shareGroups: [],
  builtIn: false,
  latestRevision: { id: REVISION, recipeId: RECIPE, number: 1, hash: "", createdAt, yaml: "" },
  revision: 1,
  createdAt,
});

const variable = (key: string, changes: Partial<RecipeFacts["variables"][number]> = {}) => ({
  key,
  description: "",
  defaultValue: null,
  required: false,
  secret: false,
  generated: false,
  type: "string" as const,
  ...changes,
});

const facts: RecipeFacts = {
  kind: "game",
  icon: null,
  description: "",
  notes: [],
  version: null,
  image: "arena:1",
  console: true,
  owner: { uid: 1000, gid: 1001 },
  variables: [
    variable("MOTD", { defaultValue: "Hello", required: true }),
    variable("PASSWORD", { secret: true }),
  ],
  volumes: [
    { name: "world", target: "/world", sizeGiB: 5 },
    { name: "logs", target: "/logs", sizeGiB: 1 },
  ],
  ports: [
    { name: "game", containerPort: 7777, protocol: "tcp", exposure: "public" },
    { name: "game-udp", containerPort: 7777, protocol: "udp", exposure: "public" },
    { name: "query", containerPort: 7778, protocol: "udp", exposure: "private" },
  ],
  limits: { cpuMillis: 1500, memoryMiB: 2048, pidsLimit: 1024 },
  steps: { install: [], update: [], reinstall: [] },
  wiped: [],
};

const context: ServerContext = {
  room: { ranges: [{ fromPort: 7000, toPort: 7010 }], claims: [] },
  recipesOnly: false,
  offeredRevisions: null,
  facts: null,
  buildAvailable: null,
};
const recipeContext: ServerContext = { ...context, facts };

const imageDraft = (changes: Partial<ServerDraft> = {}): ServerDraft => ({
  ...EMPTY_SERVER,
  name: "web",
  image: "nginx:1.27",
  ...changes,
});

const recipeDraft = (changes: Partial<ServerDraft> = {}): ServerDraft => ({
  ...withRecipe(EMPTY_SERVER, recipe, facts, context.room),
  name: "arena",
  values: { MOTD: Redacted.make("Welcome") },
  ...changes,
});

const mount = (id: number, changes: Partial<MountDraft> = {}): MountDraft => ({
  id,
  mode: "create",
  volumeId: null,
  name: null,
  suffix: "data",
  sizeGiB: "10",
  target: `/data${id}`,
  ...changes,
});

const row = (id: number, key: string, value: string, secret = false): VariableDraft => ({
  id,
  key,
  value: Redacted.make(value),
  secret,
});

const encodeUnitCreate = Schema.encodeResult(Catalog.UnitCreate);
const decodeUnitCreate = Schema.decodeResult(Catalog.UnitCreate);

const created = (draft: ServerDraft, given: ServerContext = context) => {
  const payload = Redacted.value(Result.getOrThrow(serverCreateOf(draft, given)));
  return Result.getOrThrow(Result.flatMap(encodeUnitCreate(payload), decodeUnitCreate));
};

const refusal = (draft: ServerDraft, given: ServerContext = context) =>
  Result.match(serverCreateOf(draft, given), {
    onFailure: (problem) => problem,
    onSuccess: () => null,
  });

describe("the request that creates a server", () => {
  it("leaves out what was not set, so the node applies its defaults", () => {
    assert.deepStrictEqual(created(imageDraft()), {
      name: "web",
      kind: "app",
      limits: { cpuMillis: 1000, memoryMiB: 1024, pidsLimit: 512 },
      start: true,
      process: { image: "nginx:1.27" },
    });
  });

  it("carries every setting in the node's units", () => {
    const draft = imageDraft({
      name: " web ",
      image: " nginx:1.27 ",
      user: "1000:1001",
      entrypoint: "/entry\n--flag\n\n",
      command: "serve\n\n--port 80\n",
      workingDir: " /srv ",
      scratchPaths: [" /cache ", "", "/cache"],
      shmMiB: "64",
      console: true,
      capAdd: ["CHOWN", "NET_BIND_SERVICE"],
      cores: "0.25",
      memoryGiB: "0.5",
      processes: "64",
      mounts: [
        mount(1, { sizeGiB: "1.5", target: " /data// " }),
        mount(2, { mode: "existing", volumeId: VOLUME, target: "/shared" }),
      ],
      ports: [{ id: 1, container: "80", protocol: "tcp", exposure: "public", host: "7001" }],
      variables: [row(1, " MODE ", " kept "), row(2, "TOKEN", "s3cret", true)],
      startsAfter: [DEPENDENCY],
      start: false,
    });
    assert.deepStrictEqual(created(draft), {
      name: "web",
      kind: "app",
      limits: { cpuMillis: 250, memoryMiB: 512, pidsLimit: 64 },
      start: false,
      mounts: [
        { create: { name: "web_data", capBytes: 1.5 * Bytes.GiB }, target: "/data" },
        { volumeId: VOLUME, target: "/shared" },
      ],
      ports: [{ containerPort: 80, protocol: "tcp", hostPort: 7001 }],
      variables: [
        { key: "MODE", kind: "value", value: " kept " },
        { key: "TOKEN", kind: "secret", value: "s3cret" },
      ],
      startsAfter: [DEPENDENCY],
      process: {
        image: "nginx:1.27",
        cmd: ["serve", "", "--port 80"],
        entrypoint: ["/entry", "--flag"],
        user: { uid: Ownership.containerUid(1000), gid: Ownership.containerGid(1001) },
        workingDir: "/srv",
        console: true,
        tmpfs: [{ path: "/cache" }],
        capAdd: ["NET_BIND_SERVICE", "CHOWN"],
        shmSizeBytes: 64 * Bytes.MiB,
      },
    });
  });

  it("runs a build without an image", () => {
    const draft = withBuild(imageDraft(), { id: BUILD, repository: "github.com/acme/site" });
    assert.deepStrictEqual(created(draft).process, { buildId: BUILD });
  });

  it("sends a recipe's revision and only the values that differ from its defaults", () => {
    const payload = created(recipeDraft(), recipeContext);
    assert.strictEqual(payload.kind, "game");
    assert.strictEqual(payload.recipeRevisionId, REVISION);
    assert.deepStrictEqual(payload.values, { MOTD: "Welcome" });
    assert.notProperty(payload, "process");
    const unchanged = recipeDraft({
      values: { MOTD: Redacted.make("Hello"), PASSWORD: Redacted.make("") },
    });
    assert.notProperty(created(unchanged, recipeContext), "values");
  });

  it("refuses a problem on any step, also one a quick recipe does not show", () => {
    assert.strictEqual(refusal(imageDraft({ name: " " })), "Enter a server name.");
    const hidden = recipeDraft({ cores: "0" });
    assert.notInclude(
      serverSteps(hidden).map(({ id }) => id),
      "resources",
    );
    assert.strictEqual(refusal(hidden, recipeContext), "CPU must be between 0.01 and 1000 cores.");
  });
});

describe("changing the source", () => {
  it("fills in what the recipe asks for", () => {
    const draft = withRecipe(EMPTY_SERVER, recipe, facts, context.room);
    assert.deepInclude(draft, {
      source: "recipe",
      recipeId: RECIPE,
      recipeRevisionId: REVISION,
      recipeSecrets: ["PASSWORD"],
      cores: "1.5",
      memoryGiB: "2",
      processes: "1024",
      mounts: [
        mount(1, { suffix: "world", target: "/world", sizeGiB: "5" }),
        mount(2, { suffix: "logs", target: "/logs", sizeGiB: "1" }),
      ],
      ports: [
        { id: 1, container: "7777", protocol: "both", exposure: "public", host: "7000" },
        { id: 2, container: "7778", protocol: "udp", exposure: "private", host: "" },
      ],
    });
  });

  it.each([64, 320, 832, 1500, 3500])("keeps a recipe's memory limit of %i MiB", (memoryMiB) => {
    const limited = { ...facts, limits: { ...facts.limits, memoryMiB } };
    const draft = withRecipe(EMPTY_SERVER, recipe, limited, context.room);
    const named = { ...draft, name: "arena", values: { MOTD: Redacted.make("Hi") } };
    assert.strictEqual(created(named, recipeContext).limits?.memoryMiB, memoryMiB);
  });

  it("keeps edits when the same recipe or build is picked again", () => {
    const edited = recipeDraft({ cores: "8" });
    assert.strictEqual(withRecipe(edited, recipe, facts, context.room), edited);
    const latestRevision = {
      ...recipe.latestRevision,
      id: Ids.RecipeRevisionId.make("rcv_4rjwbb"),
    };
    const newer = Catalog.Recipe.make({ ...recipe, latestRevision });
    assert.strictEqual(withRecipe(edited, newer, facts, context.room).cores, "1.5");

    const build = { id: BUILD, repository: "github.com/acme/site" };
    const built = { ...withBuild(EMPTY_SERVER, build), cores: "8" };
    assert.strictEqual(withBuild(built, build), built);
    const next = withBuild(built, { ...build, id: Ids.BuildId.make("bld_4rjwbb") });
    assert.strictEqual(next.buildId, "bld_4rjwbb");
  });

  it("replaces a suggested name and keeps a typed one", () => {
    const build = { id: BUILD, repository: "github.com/acme/site" };
    const suggested = withBuild(EMPTY_SERVER, build);
    assert.strictEqual(suggested.name, "site");
    assert.strictEqual(withImage(suggested).name, "");
    assert.strictEqual(withImage({ ...suggested, name: "mine" }).name, "mine");
    assert.strictEqual(withBuild({ ...EMPTY_SERVER, name: "  " }, build).name, "site");
  });

  it("drops the settings of the old source and keeps limits that were typed", () => {
    const typed = imageDraft({
      cores: "3",
      memoryGiB: "7",
      processes: "99",
      command: "serve",
      startsAfter: [DEPENDENCY],
      start: false,
    });
    const build = { id: BUILD, repository: "github.com/acme/site" };
    assert.deepInclude(withBuild(typed, build), {
      cores: "3",
      memoryGiB: "7",
      processes: "99",
      command: "",
      image: "",
      startsAfter: [DEPENDENCY],
      start: false,
    });
    const { cores, memoryGiB, processes } = EMPTY_SERVER;
    assert.deepInclude(withImage(recipeDraft()), {
      cores,
      memoryGiB,
      processes,
      mounts: [],
      recipeRevisionId: null,
    });
    assert.strictEqual(withImage(typed), typed);
  });

  it("gives each generated secret of a preset its own value", () => {
    const preset = APP_PRESETS.find(({ id }) => id === "rustfs");
    assert.isDefined(preset);
    const draft = withPreset(EMPTY_SERVER, preset, [Redacted.make("generated")]);
    assert.deepStrictEqual(
      draft.variables.map(({ id, key, value, secret }) => [id, key, Redacted.value(value), secret]),
      [
        [1, "RUSTFS_ACCESS_KEY", "rustfsadmin", false],
        [2, "RUSTFS_SECRET_KEY", "generated", true],
        [3, "RUSTFS_CONSOLE_ENABLE", "true", false],
        [4, "RUSTFS_OBS_LOG_DIRECTORY", "", false],
      ],
    );
    assert.deepStrictEqual(created(draft).ports, [
      { containerPort: 9000, protocol: "tcp", http: true },
      { containerPort: 9001, protocol: "tcp", http: true },
    ]);
    assert.deepStrictEqual(created(draft).mounts, [
      { create: { name: "rustfs_data", capBytes: 20 * Bytes.GiB }, target: "/data" },
    ]);
    const missing = withPreset(EMPTY_SERVER, preset, []);
    assert.strictEqual(refusal(missing), "Enter a value for the secret RUSTFS_SECRET_KEY.");
  });
});

describe("the source step", () => {
  const problem = (draft: ServerDraft, changes: Partial<ServerContext> = {}) =>
    stepProblem("source", draft, { ...context, ...changes });

  it("holds an organisation to recipes when its policy says so", () => {
    const build = imageDraft({ source: "build", buildId: BUILD });
    const preset = imageDraft({ source: "preset", presetId: "grafana" });
    for (const draft of [imageDraft(), build, preset]) {
      assert.isNull(problem(draft));
      assert.strictEqual(problem(draft, { recipesOnly: true }), "Select a recipe.");
    }
    assert.isNull(problem(recipeDraft(), { recipesOnly: true }));
  });

  it("accepts only a recipe revision that is offered", () => {
    const other = Ids.RecipeRevisionId.make("rcv_4rjwbb");
    assert.isNull(problem(recipeDraft(), { offeredRevisions: [other, REVISION] }));
    assert.strictEqual(problem(recipeDraft(), { offeredRevisions: [other] }), "Select a recipe.");
    assert.strictEqual(problem(recipeDraft({ recipeRevisionId: null })), "Select a recipe.");
  });

  it("needs a known preset and a build that still exists", () => {
    const preset = imageDraft({ source: "preset", presetId: "gone" });
    assert.strictEqual(problem(preset), "Select an app preset.");
    const build = imageDraft({ source: "build" });
    assert.strictEqual(problem(build), "Select a build to deploy.");
    const picked = { ...build, buildId: BUILD };
    assert.isNull(problem(picked, { buildAvailable: true }));
    assert.strictEqual(
      problem(picked, { buildAvailable: false }),
      "This build is unavailable. Choose another source.",
    );
  });
});

describe("the basics step", () => {
  const NONE = {
    image: null,
    name: null,
    user: null,
    workingDir: null,
    scratchPaths: null,
    shmMiB: null,
  };

  it("accepts blank optional fields and values at their bounds", () => {
    assert.deepStrictEqual(basicsProblems(imageDraft()), NONE);
    const blank = { user: " ", workingDir: " ", shmMiB: " ", scratchPaths: [" "] };
    assert.deepStrictEqual(basicsProblems(imageDraft(blank)), NONE);
    const filled = { user: "0", workingDir: " /srv", shmMiB: "1", scratchPaths: ["/cache"] };
    assert.deepStrictEqual(
      basicsProblems(imageDraft({ ...filled, name: ` ${"a".repeat(64)} ` })),
      NONE,
    );
  });

  it("names each field that does not fit", () => {
    const wrong = imageDraft({
      image: "sha256:0123",
      name: "a".repeat(65),
      user: "root",
      workingDir: "srv/",
      scratchPaths: ["/cache", "cache"],
      shmMiB: "0",
    });
    assert.deepStrictEqual(basicsProblems(wrong), {
      image: "Enter a registry image, such as postgres:18.",
      name: "Server names can be at most 64 characters.",
      user: "Enter a whole UID (0 or higher), or UID:GID.",
      workingDir: "Working directory must start with /.",
      scratchPaths: "A scratch path must start with /.",
      shmMiB: "Shared memory must be a whole number of MiB, 1 or more.",
    });
    assert.strictEqual(
      basicsProblems(imageDraft({ image: " " })).image,
      "Enter a container image.",
    );
    assert.strictEqual(
      basicsProblems(imageDraft({ source: "preset", image: "" })).image,
      "Enter a container image.",
    );
  });

  it("checks a recipe's values, and not process settings it does not have", () => {
    const draft = recipeDraft({
      user: "root",
      workingDir: "srv",
      shmMiB: "x",
      scratchPaths: ["cache"],
      image: "",
    });
    assert.isNull(stepProblem("basics", draft, recipeContext));
    assert.strictEqual(
      stepProblem("basics", { ...draft, values: {} }, recipeContext),
      "Enter a value for MOTD.",
    );
    assert.isNull(stepProblem("basics", imageDraft(), recipeContext));
  });
});

describe("resource limits", () => {
  const { cpuMillis, memoryMiB, pidsLimit } = Catalog.LIMIT_BOUNDS;
  const CORES = "CPU must be between 0.01 and 1000 cores.";
  const MEMORY = "Memory must be between 6 MiB and 1048576 GiB.";
  const PROCESSES = "Process limit must be a whole number between 1 and 4096.";
  const NONE = { cores: null, memoryGiB: null, processes: null };
  const limitsAt = (bound: "min" | "max", offset = 0) =>
    imageDraft({
      cores: `${(cpuMillis[bound] + offset) / 1000}`,
      memoryGiB: `${(memoryMiB[bound] + offset) / 1024}`,
      processes: `${pidsLimit[bound] + offset}`,
    });
  const every = { cores: CORES, memoryGiB: MEMORY, processes: PROCESSES };

  it("includes both bounds and nothing outside them", () => {
    assert.deepStrictEqual(limitProblems(limitsAt("min")), NONE);
    assert.deepStrictEqual(limitProblems(limitsAt("max")), NONE);
    assert.deepStrictEqual(limitProblems(limitsAt("min", -1)), every);
    assert.deepStrictEqual(limitProblems(limitsAt("max", 1)), every);
  });

  it.each(["", " ", "abc", "-1", "Infinity"])("refuses %j as an amount", (typed) => {
    const draft = imageDraft({ cores: typed, memoryGiB: typed, processes: typed });
    assert.deepStrictEqual(limitProblems(draft), every);
  });

  it("refuses a fraction of a process", () => {
    assert.strictEqual(limitProblems(imageDraft({ processes: "1.5" })).processes, PROCESSES);
  });

  it("keeps shared memory within the memory limit, except for a recipe", () => {
    const shared = (shmMiB: string) => imageDraft({ memoryGiB: "0.5", shmMiB });
    assert.isNull(limitProblems(shared("512")).memoryGiB);
    assert.strictEqual(
      limitProblems(shared("513")).memoryGiB,
      "Shared memory (/dev/shm) can be at most the memory limit, 512 MiB.",
    );
    assert.isNull(limitProblems({ ...shared("513"), source: "recipe" }).memoryGiB);
  });
});

describe("mounts", () => {
  const problem = (...mounts: ReadonlyArray<MountDraft>) =>
    stepProblem("resources", imageDraft({ mounts }), context);
  const existing = (id: number, volumeId: MountDraft["volumeId"]) =>
    mount(id, { mode: "existing", volumeId });

  it("suggests a path that is free, also after a mount was removed", () => {
    const three = addMount(addMount(addMount([], "create"), "create"), "existing");
    assert.deepStrictEqual(
      three.map(({ id, target, mode }) => [id, target, mode]),
      [
        [1, "/data", "create"],
        [2, "/data2", "create"],
        [3, "/data3", "existing"],
      ],
    );
    const without = (removed: number) => three.filter(({ id }) => id !== removed);
    assert.strictEqual(addMount(without(2), "create").at(-1)?.target, "/data2");
    assert.strictEqual(addMount(without(1), "create").at(-1)?.target, "/data");
    assert.strictEqual(addMount([mount(1, { target: "/data/" })], "create")[1]?.target, "/data2");
  });

  it("names new volumes after the server, each differently", () => {
    const names = (name: string, ...mounts: ReadonlyArray<MountDraft>) =>
      Array.from(newVolumeNames({ name, mounts }).values());
    const chosen = mount(3, { name: " web_data " });
    assert.deepStrictEqual(names(" web ", mount(1), mount(2), chosen, existing(4, VOLUME)), [
      "web_data2",
      "web_data3",
      "web_data",
    ]);
    assert.deepStrictEqual(names(" ", mount(1)), [""]);
  });

  it("cuts a suggested volume name to 64 characters without splitting one", () => {
    const suggested = (name: string) => newVolumeNames({ name, mounts: [mount(1)] }).get(1);
    assert.strictEqual(suggested("a".repeat(64)), `${"a".repeat(59)}_data`);
    assert.strictEqual(suggested(`${"a".repeat(58)}😀b`), `${"a".repeat(58)}_data`);
    assert.strictEqual(suggested(`${"a".repeat(58)} b`), `${"a".repeat(58)}_data`);
  });

  it("accepts new and existing volumes together", () => {
    assert.isNull(problem());
    assert.isNull(problem(mount(1), mount(2), existing(3, VOLUME), existing(4, OTHER_VOLUME)));
    assert.isNull(problem(mount(1, { name: "a".repeat(64) })));
  });

  it("refuses a volume that is missing or used twice", () => {
    assert.strictEqual(
      problem(existing(1, null)),
      "Select a volume for each mount, or remove the row.",
    );
    assert.strictEqual(
      problem(existing(1, VOLUME), existing(2, VOLUME)),
      "Each volume can only be mounted once.",
    );
  });

  it("refuses a new volume without a usable name or size", () => {
    assert.strictEqual(problem(mount(1, { name: " " })), "Enter a name for each new volume.");
    assert.strictEqual(
      problem(mount(1, { name: "a".repeat(65) })),
      "Volume names can be at most 64 characters.",
    );
    assert.strictEqual(
      problem(mount(1, { name: "same" }), mount(2, { name: "same " })),
      "Give each new volume its own name.",
    );
    for (const sizeGiB of ["", "0", "-1", "ten"]) {
      assert.strictEqual(
        problem(mount(1, { sizeGiB })),
        "Each new volume's disk limit must be greater than zero.",
      );
    }
  });

  it("refuses a relative path and two mounts at the same one", () => {
    assert.strictEqual(
      problem(mount(1, { target: "data/" })),
      "Each mount path must start with /.",
    );
    assert.strictEqual(
      problem(mount(1, { target: "/data" }), mount(2, { target: " /data// " })),
      "Another volume is already mounted at /data.",
    );
  });
});

describe("variables and ports", () => {
  it("accepts an empty value and refuses an empty secret", () => {
    assert.deepStrictEqual(variableProblems([row(1, "EMPTY", ""), row(2, "TOKEN", "", true)]), [
      null,
      "Enter a value for the secret TOKEN.",
    ]);
  });

  it("points at the row that is wrong", () => {
    const rows = [
      row(1, "MODE", "a"),
      row(2, " MODE ", "b"),
      row(3, " ", "c"),
      row(4, "1ST", "d"),
      row(5, "NUL", "a\0b"),
      row(6, "LONG", "a".repeat(65_537)),
      row(7, "FULL", "a".repeat(65_536)),
      row(8, "ESCAPED", `${"a".repeat(65_533)}\${{`),
    ];
    assert.deepStrictEqual(variableProblems(rows), [
      null,
      "MODE is defined more than once.",
      "Enter a name for each variable, or remove the row.",
      "1ST: use letters, numbers, and underscores only, not starting with a number.",
      "NUL: remove the NUL character.",
      "LONG: this value is too long.",
      null,
      "ESCAPED: this value is too long.",
    ]);
  });

  it("gives the server a value as it was typed, template braces included", () => {
    const typed = ["${{ x }}", "$${{ x }}"];
    const variables = typed.map((value, index) => row(index + 1, `V${index}`, value));
    assert.deepStrictEqual(
      created(imageDraft({ variables })).variables?.map(({ value }) => value),
      typed,
    );
  });

  it("holds the network step until ports and variables are both valid", () => {
    const problem = (changes: Partial<ServerDraft>) =>
      stepProblem("network", imageDraft(changes), context);
    assert.strictEqual(
      problem({ ports: addPort([]) }),
      "Container port must be between 1 and 65535.",
    );
    assert.strictEqual(
      problem({ variables: addVariable([]) }),
      "Enter a name for each variable, or remove the row.",
    );
    assert.isNull(problem({}));
  });

  it("adds rows that are private and not secret", () => {
    const port = { container: "", protocol: "tcp", exposure: "private", host: "" } as const;
    assert.deepStrictEqual(addPort([{ ...port, id: 4 }]), [
      { ...port, id: 4 },
      { ...port, id: 5 },
    ]);
    const [first, second] = addVariable([row(4, "MODE", "a")]);
    assert.strictEqual(first?.key, "MODE");
    assert.deepInclude(second, { id: 5, key: "", secret: false });
  });
});

describe("the steps", () => {
  it("skips resources and network for a recipe until they are customized", () => {
    const idsOf = (draft: ServerDraft) => serverSteps(draft).map(({ id }) => id);
    const every = ["source", "basics", "resources", "network", "review"];
    assert.deepStrictEqual(idsOf(recipeDraft()), ["source", "basics", "review"]);
    assert.deepStrictEqual(idsOf(recipeDraft({ customize: true })), every);
    assert.deepStrictEqual(idsOf(imageDraft()), every);
  });

  it("reaches as far as the first step with a problem", () => {
    assert.strictEqual(reachableStep(imageDraft(), context), 4);
    assert.strictEqual(reachableStep(imageDraft({ cores: "0" }), context), 2);
    assert.strictEqual(reachableStep(imageDraft({ name: "" }), context), 1);
    assert.strictEqual(reachableStep(recipeDraft(), recipeContext), 2);
  });
});

describe("the owner of an existing volume", () => {
  const owner = { uid: 1000, gid: 1001 };
  const volume = { ownerUid: 1000, ownerGid: 1001, shareGroupGid: null };

  it("comes from the recipe or the typed user", () => {
    assert.deepStrictEqual(draftOwner(recipeDraft({ user: "5" }), facts), owner);
    assert.isNull(draftOwner(recipeDraft({ user: "5" }), null));
    assert.deepStrictEqual(draftOwner(imageDraft({ user: "5" }), facts), { uid: 5, gid: 5 });
    assert.isNull(draftOwner(imageDraft(), facts));
  });

  it("is warned about only when the node would refuse the mount", () => {
    assert.isNull(volumeOwnerWarning(volume, owner));
    assert.isNull(volumeOwnerWarning({ ...volume, ownerUid: 5 }, null));
    assert.isNull(volumeOwnerWarning({ ...volume, ownerUid: null }, owner));
    assert.isNull(volumeOwnerWarning({ ...volume, ownerUid: 5, shareGroupGid: 7 }, owner));
    for (const other of [{ ownerUid: 5 }, { ownerGid: 5 }]) {
      assert.include(volumeOwnerWarning({ ...volume, ...other }, owner), "will be rejected");
    }
  });
});

describe("the draft a tab keeps", () => {
  it("does not contain secrets, and restores everything else", () => {
    const draft = recipeDraft({
      values: { MOTD: Redacted.make("Welcome"), PASSWORD: Redacted.make("s3cret") },
      variables: [row(1, "MODE", "fast"), row(2, "TOKEN", "t0ken", true)],
    });
    const kept = keptOf(draft);
    assert.deepStrictEqual(kept.values, { MOTD: "Welcome" });
    assert.deepStrictEqual(
      kept.variables.map(({ key, value, secret }) => [key, value, secret]),
      [
        ["MODE", "fast", false],
        ["TOKEN", "", true],
      ],
    );
    const restored = draftOfKept(kept);
    assert.deepStrictEqual(keptOf(restored), kept);
    assert.strictEqual(created({ ...restored, variables: [] }, recipeContext).name, "arena");
  });

  it("is kept only once something was entered", () => {
    assert.isFalse(isModified({ ...EMPTY_SERVER }));
    assert.isTrue(isModified({ ...EMPTY_SERVER, name: "web" }));
  });
});
