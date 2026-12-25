import { assert, describe, it } from "@effect/vitest";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import * as RecipeFormat from "./RecipeFormat.ts";

const BASE = {
  slug: "db",
  name: "Database",
  runtime: { image: "postgres:18", user: { uid: 999, gid: 999 } },
};

/** `value[key]` of a JSON Schema read without its types. */
const field = (value: unknown, key: string): unknown =>
  typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined;

const problemsOf = (raw: unknown) => {
  const checked = RecipeFormat.validate(raw);
  return Result.isFailure(checked) ? checked.failure : [];
};

describe("RecipeFormat", () => {
  it("takes software as the image decides it: no command, directory, volume or step", () => {
    const checked = RecipeFormat.validate({
      ...BASE,
      kind: "app",
      runtime: { ...BASE.runtime, stopSignal: "SIGINT" },
      ports: [{ name: "sql", containerPort: 5432 }],
      variables: { POSTGRES_PASSWORD: { secret: true, generate: { length: 32 } } },
      readiness: { type: "tcp", port: 5432 },
    });
    if (Result.isFailure(checked))
      return assert.fail(checked.failure.map(RecipeFormat.issueText).join("; "));
    assert.strictEqual(checked.success.kind, "app");
    assert.deepStrictEqual(checked.success.volumes, []);
    assert.deepStrictEqual(checked.success.install, []);
    assert.deepStrictEqual(checked.success.ports, [
      { name: "sql", containerPort: 5432, protocol: "tcp", http: false },
    ]);
  });

  it("only routes TCP over HTTP and rejects conflicting exposure fields", () => {
    const port = { name: "web", containerPort: 8080 };
    assert.deepStrictEqual(
      problemsOf({ ...BASE, ports: [{ ...port, protocol: "udp", exposure: "http" }] }),
      [{ path: ["ports", 0, "exposure"], message: "HTTP runs over tcp" }],
    );
    assert.isNotEmpty(
      problemsOf({ ...BASE, ports: [{ ...port, http: true, exposure: "private" }] }),
    );
  });

  it("takes any icon name, since the panel owns the list, but no URL or image data", () => {
    assert.deepStrictEqual(problemsOf({ ...BASE, icon: "from-a-newer-panel" }), []);
    for (const icon of ["https://example.com/a.png", "data:image/png;base64,AAAA", ""]) {
      assert.deepStrictEqual(
        problemsOf({ ...BASE, icon }).map((problem) => problem.path),
        [["icon"]],
      );
    }
  });

  it("reads a recipe without a kind as a game, and its console line as before", () => {
    const checked = RecipeFormat.validate({ ...BASE, readiness: { doneLine: "Done" } });
    if (Result.isFailure(checked))
      return assert.fail(checked.failure.map(RecipeFormat.issueText).join("; "));
    assert.strictEqual(checked.success.kind, "game");
    assert.deepStrictEqual(checked.success.readiness, { doneLine: "Done", timeoutMs: 300_000 });
  });

  it("puts each problem at its path, the readiness form the document meant only", () => {
    assert.deepStrictEqual(problemsOf({ ...BASE, readiness: { type: "http", port: 3000 } }), [
      { path: ["readiness", "path"], message: "Missing key" },
    ]);
    for (const type of ["constructor", "toString", "__proto__"]) {
      assert.deepStrictEqual(
        problemsOf({ ...BASE, readiness: { type } }),
        problemsOf({ ...BASE, readiness: { type: "ping" } }),
        type,
      );
    }
    assert.deepStrictEqual(problemsOf({ ...BASE, readiness: { type: "ping" } }), [
      {
        path: ["readiness", "type"],
        message: "must be one of running, tcp, http, docker, console",
      },
    ]);
    assert.deepStrictEqual(problemsOf({ ...BASE, readiness: { doneLine: "x", port: 1 } }), [
      { path: ["readiness", "port"], message: "Expected no excess property" },
    ]);
    assert.deepStrictEqual(
      problemsOf({
        ...BASE,
        architectures: ["arm64", "arm64"],
        ports: [{ name: "q", containerPort: 1, protocol: "udp", http: true }],
        install: [{ shell: { script: "echo" } }],
      }),
      [
        { path: ["install"], message: "steps run in a volume: declare one" },
        { path: ["ports", 0, "http"], message: "HTTP runs over tcp" },
        { path: ["architectures", 1], message: "arm64 is listed twice" },
      ],
    );
    assert.deepStrictEqual(
      problemsOf({
        ...BASE,
        variables: {
          A: { generate: { length: 32 } },
          B: { secret: true, required: true, generate: { length: 32 } },
        },
      }).map(RecipeFormat.issueText),
      [
        "variables.A.generate: only secret variables are generated",
        "variables.B.generate: a generated variable is not required",
      ],
    );
    assert.deepStrictEqual(
      problemsOf({ ...BASE, variables: { C: { secret: true, generate: { length: 8 } } } }).map(
        RecipeFormat.issueText,
      ),
      ["variables.C.generate.length: Expected a value between 16 and 256"],
    );
  });

  it("asks a generated secret's length as a field, never a bare number", () => {
    assert.deepStrictEqual(
      problemsOf({ ...BASE, variables: { C: { secret: true, generate: 32 } } }).map(
        RecipeFormat.issueText,
      ),
      ["variables.C.generate: Expected object"],
    );
  });

  it("names variables as servers do, and says what a name may look like at a bad one", () => {
    const checked = RecipeFormat.validate({
      ...BASE,
      variables: { database__client: { default: "mysql" }, http_proxy: {} },
    });
    assert.isTrue(Result.isSuccess(checked), "lowercase names, as Ghost's");
    assert.deepStrictEqual(problemsOf({ ...BASE, variables: { "data-base": {}, "1st": {} } }), [
      {
        path: ["variables", "data-base"],
        message:
          "must be a variable name: letters, digits and _, not starting with a digit, at most 128 long",
      },
      {
        path: ["variables", "1st"],
        message:
          "must be a variable name: letters, digits and _, not starting with a digit, at most 128 long",
      },
    ]);
    const steam = {
      ...BASE,
      volumes: [{ name: "srv", target: "/srv" }],
      variables: { steam_user: {}, steam_password: { secret: true } },
      install: [
        {
          steamcmd: {
            appId: 1,
            installDir: "/srv",
            login: { username: "steam_user", password: "steam_password" },
          },
        },
      ],
    };
    assert.deepStrictEqual(problemsOf(steam), [], "a Steam login names them alike");
    const inherited = structuredClone(steam);
    for (const { steamcmd } of inherited.install) steamcmd.login.username = "toString";
    assert.deepStrictEqual(problemsOf(inherited), [
      {
        path: ["install", 0, "steamcmd", "login", "username"],
        message: "does not match a declared variable",
      },
    ]);
  });

  it("reads a console line from the output, with or without a console to type in", () => {
    const checked = RecipeFormat.validate({
      ...BASE,
      readiness: { type: "console", doneLine: "Ready to accept connections" },
    });
    assert.isTrue(Result.isSuccess(checked));
    assert.deepStrictEqual(problemsOf({ ...BASE, lifecycle: { stop: ["end"] } }), [
      { path: ["lifecycle", "stop"], message: "stop commands need runtime.console: true" },
    ]);
  });

  it("complains about a check's keys once, never in the first format's words too", () => {
    assert.deepStrictEqual(
      problemsOf({ ...BASE, readiness: { type: "tcp", port: 5432, doneLine: "" } }),
      [{ path: ["readiness", "doneLine"], message: "Expected no excess property" }],
    );
    assert.deepStrictEqual(
      problemsOf({ ...BASE, readiness: { type: "http", port: 80, path: "/", timeoutMs: "x" } }),
      [{ path: ["readiness", "timeoutMs"], message: "Expected no excess property" }],
    );
  });

  it("points at the repeated item, not its list", () => {
    assert.deepStrictEqual(
      problemsOf({
        ...BASE,
        ports: [
          { name: "a", containerPort: 1 },
          { name: "a", containerPort: 1 },
        ],
        volumes: [
          { name: "v", target: "/" },
          { name: "v", target: "/" },
        ],
      }),
      [
        { path: ["volumes", 1, "name"], message: "v is declared twice" },
        { path: ["volumes", 1, "target"], message: "two volumes mount at /" },
        { path: ["volumes", 0, "target"], message: "a volume cannot mount at /" },
        { path: ["volumes", 1, "target"], message: "a volume cannot mount at /" },
        { path: ["ports", 1, "name"], message: "a is declared twice" },
        { path: ["ports", 1, "containerPort"], message: "1/tcp is declared twice" },
      ],
    );
  });

  it("asks for a check where readiness is not one, and an architecture where none is listed", () => {
    assert.deepStrictEqual(problemsOf({ ...BASE, readiness: 5 }), [
      { path: ["readiness"], message: "must be a check such as { type: tcp, port: 5432 }" },
    ]);
    assert.deepStrictEqual(problemsOf({ ...BASE, architectures: [] }), [
      { path: ["architectures"], message: "must list at least one architecture" },
    ]);
  });

  it("runs with fixed values beside the variables, never in place of one", () => {
    const runtime = { ...BASE.runtime, env: { HOME: "/data" } };
    const checked = RecipeFormat.validate({ ...BASE, runtime });
    if (Result.isFailure(checked))
      return assert.fail(checked.failure.map(RecipeFormat.issueText).join("; "));
    assert.deepStrictEqual(checked.success.runtime.env, { HOME: "/data" });
    assert.deepStrictEqual(problemsOf({ ...BASE, runtime, variables: { HOME: {} } }), [
      { path: ["runtime", "env", "HOME"], message: "HOME is a variable: set it there" },
    ]);
    assert.deepStrictEqual(
      problemsOf({ ...BASE, runtime: { ...BASE.runtime, env: { "1HOME": "/data" } } }),
      [
        {
          path: ["runtime", "env", "1HOME"],
          message:
            "must be a variable name: letters, digits and _, not starting with a digit, at most 128 long",
        },
      ],
    );
    // A process environment cannot hold one: Node refuses it when the container is made.
    assert.deepStrictEqual(
      problemsOf({ ...BASE, runtime: { ...BASE.runtime, env: { HOME: "/da\0ta" } } }),
      [{ path: ["runtime", "env", "HOME"], message: "Cannot contain a NUL character." }],
    );
  });

  it("refuses a recipe on an architecture it does not list", () => {
    const checked = RecipeFormat.validate({ ...BASE, architectures: ["amd64"] });
    if (Result.isFailure(checked)) return assert.fail("valid");
    assert.isUndefined(RecipeFormat.architectureProblem(checked.success, "amd64"));
    assert.strictEqual(
      RecipeFormat.architectureProblem(checked.success, "arm64"),
      "Database runs on amd64 only, and this node is arm64.",
    );
  });

  it("gives a form its titles, help, bounds and defaults as JSON Schema", () => {
    const { definitions } = Schema.toJsonSchemaDocument(RecipeFormat.Recipe);
    assert.deepNestedInclude(definitions, {
      "Recipe.properties.kind.title": "Kind",
      "Recipe.properties.kind.default": "game",
      "Recipe.properties.runtime.properties.stopSignal.title": "Stop signal",
      "Recipe.properties.limits.properties.memoryMiB.title": "Memory",
      "Recipe.properties.limits.properties.memoryMiB.minimum": 16,
      "Recipe.properties.limits.properties.memoryMiB.default": 1024,
      "Recipe.properties.tmpfs.title": "In-memory directories",
      "Recipe.properties.lifecycle.title": "Lifecycle",
      "Recipe.properties.lifecycle.properties.stop.title": "Stop commands",
      "Recipe.properties.managedFiles.items.title": "Managed file",
      "Recipe.properties.keyPatches.items.title": "Key patch",
      "Recipe.properties.install.items.anyOf[0].title": "Shell step",
      "Recipe.properties.install.items.anyOf[1].title": "SteamCMD step",
      "Recipe.properties.install.items.anyOf[2].title": "GitHub release step",
    });
    assert.deepNestedInclude(definitions, {
      "Recipe.description": "Recipe YAML schema before cross-field semantic validation.",
    });
    const kind = field(field(field(definitions, "Recipe"), "properties"), "kind");
    assert.include(
      String(field(kind, "description")),
      "A server can only switch to revisions of the same kind",
    );
  });

  it("titles a variable's default beside the shared value rules", () => {
    const { definitions } = Schema.toJsonSchemaDocument(RecipeFormat.Recipe);
    const variables = field(field(field(definitions, "Recipe"), "properties"), "variables");
    const patterns = field(variables, "patternProperties");
    const [variable] =
      typeof patterns === "object" && patterns !== null ? Object.values(patterns) : [];
    assert.strictEqual(field(field(field(variable, "properties"), "default"), "title"), "Default");
  });

  it("leaves out of the shared JSON Schema what only old documents hold, and marks the old readiness", () => {
    const schema = RecipeFormat.jsonSchema();
    assert.notNestedProperty(schema, "$defs.Recipe.properties.lifecycle.properties.backup");
    assert.nestedPropertyVal(schema, "$defs.Recipe.properties.readiness.anyOf[1].deprecated", true);
    const old = RecipeFormat.validate({ ...BASE, lifecycle: { backup: "pause" } });
    assert.isTrue(Result.isSuccess(old), "still read");
  });
});
