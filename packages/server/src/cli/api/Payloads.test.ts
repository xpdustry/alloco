/**
 * What the CLI sends for what it was given: secrets only from a file, stdin, or the environment
 * and never printed back, inputs from stdin, and flags mapped onto the contract's payloads.
 */
import { Access } from "@alloco/contract";
import { assert, describe, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";

import { EXIT } from "./Exit.ts";
import { alloco, CURSOR, node, type Sent } from "./TestNode.ts";

const ORG = "org_01m83gn9e8ef7bz15dxksj99sv";
const PROJECT = "prj_01m83gn9e8ef7bz15dxksj99sv";
const UNIT = "unt_01m83gn9e8ef7bz15dxksj99sv";
const PERSON = "per_01m83gn9e8ef7bz15dxksj99sv";
const PORT = "prt_01m83gn9e8ef7bz15dxksj99sv";
const POLICY = "bpl_01m83gn9e8ef7bz15dxksj99sv";
const INTEGRATION = "int_01m83gn9e8ef7bz15dxksj99sv";
const DOMAIN = "dom_01m83gn9e8ef7bz15dxksj99sv";
const FILE = "mfl_01m83gn9e8ef7bz15dxksj99sv";
const RANGE = "rng_01m83gn9e8ef7bz15dxksj99sv";
const RUN = "run_01m83gn9e8ef7bz15dxksj99sv";
const ROLE = "rol_01m83gn9e8ef7bz15dxksj99sv";
const RECIPE = "rcp_01m83gn9e8ef7bz15dxksj99sv";
const OTHER_RECIPE = "rcp_01m83gn9e8ef7bz15dxksj99sw";
const AT = "2026-11-23T10:00:00.000Z";
const SECRET = "cf-token-do-not-print";

/** What the node answers when asked whose `id` is. */
const parent = (id: string, parentId: string) => ({
  [`/v1/resources/${id}/parent`]: { id, parentId },
});

const writes = (sent: ReadonlyArray<Sent>) => Arr.filter(sent, (one) => one.method !== "GET");

/** Answers every write with `json` as `status`, and reads with what `reads` holds for their path. */
const answering = (json: unknown, reads: Readonly<Record<string, unknown>> = {}, status = 201) =>
  node(({ method, path }) => {
    if (method === "GET") {
      const read = reads[path];
      return read === undefined ? undefined : { status: 200, json: read };
    }
    return { status, json };
  });

const INTEGRATION_WIRE = {
  id: INTEGRATION,
  organisationId: ORG,
  name: "dns",
  kind: "cloudflare",
  address: "example.com",
  accessKeyId: null,
  username: null,
  hasCredential: true,
  revision: 1,
  createdAt: AT,
  updatedAt: AT,
};

const ORG_READ = {
  [`/v1/orgs/${ORG}`]: {
    cursor: CURSOR,
    organisation: {
      id: ORG,
      name: "main",
      budget: { cpuMillis: null, memoryMiB: null, diskMiB: null },
      recipePolicy: { recipesOnly: false, allowedRecipeIds: [RECIPE] },
      portRanges: [],
      revision: 3,
      createdAt: AT,
    },
  },
};

const RECIPES_READ = {
  "/v1/recipes": {
    cursor: CURSOR,
    recipes: [
      {
        id: RECIPE,
        slug: "paper",
        name: "Paper",
        shareGroups: [],
        latestRevision: {
          id: "rcv_01m83gn9e8ef7bz15dxksj99sv",
          recipeId: RECIPE,
          number: 1,
          hash: "h",
          createdAt: AT,
          yaml: "name: Paper\n",
        },
        revision: 1,
        createdAt: AT,
      },
    ],
  },
};

const CREATE_INTEGRATION = [
  "integration",
  "create",
  "--org",
  ORG,
  "--name",
  "dns",
  "--kind",
  "cloudflare",
  "--address",
  "example.com",
];

/** What one run of `argv` wrote, as method, path, and body. */
const sentFor = Effect.fn("Payloads.sentFor")(function* (
  argv: ReadonlyArray<string>,
  reads: Readonly<Record<string, unknown>> = {},
) {
  const fake = answering({}, reads);
  yield* alloco(argv, fake);
  return Arr.map(writes(fake.sent), (one) => [one.method, one.path, one.body]);
});

describe("cli/api payloads", () => {
  it.effect("sends a credential read from stdin or the environment, and never prints it", () =>
    Effect.gen(function* () {
      const fromStdin = answering(INTEGRATION_WIRE);
      const piped = yield* alloco(
        [...CREATE_INTEGRATION, "--credential-file", "-", "--json"],
        fromStdin,
        {
          stdin: `${SECRET}\n`,
        },
      );
      assert.strictEqual(piped.code, EXIT.ok);
      assert.deepStrictEqual(fromStdin.sent[0]?.body, {
        name: "dns",
        kind: "cloudflare",
        address: "example.com",
        credential: SECRET,
      });
      assert.notInclude([...piped.out, ...piped.err].join("\n"), SECRET);

      const fromEnv = answering(INTEGRATION_WIRE);
      const exported = yield* alloco(
        [...CREATE_INTEGRATION, "--credential-env", "CF_TOKEN"],
        fromEnv,
        {
          env: { CF_TOKEN: SECRET },
        },
      );
      assert.strictEqual(exported.code, EXIT.ok);
      assert.deepStrictEqual(fromEnv.sent[0]?.body, fromStdin.sent[0]?.body);
      assert.notInclude([...exported.out, ...exported.err].join("\n"), SECRET);
    }),
  );

  it.effect("takes no secret on the command line, and sends nothing when given one", () =>
    Effect.gen(function* () {
      const fake = answering({});
      const flagged = yield* alloco([...CREATE_INTEGRATION, "--credential", SECRET], fake);
      assert.strictEqual(flagged.code, EXIT.invalid);
      assert.notInclude([...flagged.out, ...flagged.err].join("\n"), SECRET);
      const positional = yield* alloco(
        ["variable", "set", "--project", PROJECT, "RCON_PASSWORD", SECRET, "--secret"],
        fake,
      );
      assert.strictEqual(positional.code, EXIT.invalid);
      assert.include(positional.err.join("\n"), "never goes on the command line");
      assert.deepStrictEqual(fake.sent, []);
    }),
  );

  it.effect("sets a secret from the environment, based on the revision it read", () =>
    Effect.gen(function* () {
      const variables = `/v1/projects/${PROJECT}/variables`;
      const fake = answering([], { [variables]: { cursor: CURSOR, variables: [] } }, 200);
      const ran = yield* alloco(
        [
          "variable",
          "set",
          "--project",
          PROJECT,
          "RCON_PASSWORD",
          "--secret",
          "--value-env",
          "RCON",
        ],
        fake,
        { env: { RCON: SECRET } },
      );
      assert.strictEqual(ran.code, EXIT.ok);
      assert.deepStrictEqual(writes(fake.sent), [
        {
          method: "POST",
          path: variables,
          body: {
            edits: [
              { op: "set", key: "RCON_PASSWORD", kind: "secret", value: SECRET, revision: null },
            ],
          },
        },
      ]);
    }),
  );

  it.effect("says a token cannot reveal a secret, naming the right it lacks", () =>
    Effect.gen(function* () {
      const fake = node(() => ({
        status: 403,
        json: {
          type: "https://alloco.dev/problems/forbidden",
          title: "Forbidden",
          status: 403,
          missing: [{ kind: "person" }],
        },
      }));
      const ran = yield* alloco(["variable", "reveal", "--unit", UNIT, "RCON_PASSWORD"], fake);
      assert.strictEqual(ran.code, EXIT.denied);
      assert.include(ran.err.join("\n"), "missing: a signed-in user (not an agent token)");
      assert.deepStrictEqual(ran.out, []);
    }),
  );

  it.effect("reads a recipe's YAML from stdin", () =>
    Effect.gen(function* () {
      const yaml = "name: Paper\nimage: eclipse-temurin:21\n";
      const fake = answering({});
      yield* alloco(["recipe", "create", "--slug", "paper", "--name", "Paper", "-"], fake, {
        stdin: yaml,
      });
      assert.deepStrictEqual(fake.sent[0]?.body, { slug: "paper", name: "Paper", yaml });
    }),
  );

  it.effect("maps flags onto each group's payload", () =>
    Effect.gen(function* () {
      const sent1 = yield* sentFor([
        "role",
        "create",
        "--org",
        ORG,
        "--name",
        "Console",
        "--level",
        "console=write",
      ]);
      assert.deepStrictEqual(sent1, [
        [
          "POST",
          `/v1/orgs/${ORG}/roles`,
          {
            name: "Console",
            levels: {
              console: "write",
              power: "none",
              data: "none",
              config: "none",
              network: "none",
              access: "none",
              node: "none",
            },
          },
        ],
      ]);
      const sent2 = yield* sentFor(["member", "grant", PERSON, "Operator", "--project", PROJECT]);
      assert.deepStrictEqual(sent2, [
        [
          "POST",
          "/v1/memberships",
          { personId: PERSON, scope: `project:${PROJECT}`, roleId: Access.OPERATOR_ROLE_ID },
        ],
      ]);
      const sent3 = yield* sentFor(
        [
          "key-patch",
          "set",
          "--unit",
          UNIT,
          "/data/server.properties",
          "--format",
          "properties",
          "--entry",
          "max-players=20",
          "--entry",
          "pvp=true",
          "--entry",
          'level-seed="20"',
          "--entry",
          "motd=a=b",
        ],
        { [`/v1/units/${UNIT}/key-patches`]: { cursor: CURSOR, patches: [] } },
      );
      assert.deepStrictEqual(sent3, [
        [
          "PUT",
          `/v1/units/${UNIT}/key-patches`,
          {
            target: "/data/server.properties",
            format: "properties",
            entries: [
              { key: "max-players", value: 20 },
              { key: "pvp", value: true },
              { key: "level-seed", value: "20" },
              { key: "motd", value: "a=b" },
            ],
            revision: null,
          },
        ],
      ]);
      const sent4 = yield* sentFor(
        ["port", "edit", PORT, "--host-port", "none"],
        parent(PORT, UNIT),
      );
      assert.deepStrictEqual(sent4, [
        ["PATCH", `/v1/units/${UNIT}/ports/${PORT}`, { hostPort: null }],
      ]);
      const sent5 = yield* sentFor(
        ["org", "port-range", "set", "25565", "27000-27010", "--org", ORG],
        ORG_READ,
      );
      assert.deepStrictEqual(sent5, [
        [
          "PUT",
          `/v1/orgs/${ORG}/port-ranges`,
          {
            ranges: [
              { fromPort: 25565, toPort: 25565 },
              { fromPort: 27000, toPort: 27010 },
            ],
            revision: 3,
          },
        ],
      ]);
      const sent6 = yield* sentFor([
        "backup",
        "policy",
        "create",
        "--org",
        ORG,
        "--name",
        "nightly",
        "--keep",
        "last=3",
        "--keep",
        "daily=7",
      ]);
      assert.deepStrictEqual(sent6, [
        [
          "POST",
          `/v1/orgs/${ORG}/backup-policies`,
          { name: "nightly", tiers: { last: 3, daily: 7 }, destination: { kind: "local" } },
        ],
      ]);
    }),
  );

  it.effect("replaces only the half of a recipe policy it is given, resolving slugs", () =>
    Effect.gen(function* () {
      const reads = { ...ORG_READ, ...RECIPES_READ };
      const policy = `/v1/orgs/${ORG}/recipe-policy`;
      const only = yield* sentFor(["org", "recipe-policy", ORG, "--recipes-only"], reads);
      assert.deepStrictEqual(only, [
        ["PUT", policy, { recipesOnly: true, allowedRecipeIds: [RECIPE], revision: 3 }],
      ]);
      const listed = yield* sentFor(
        ["org", "recipe-policy", ORG, "--allow", "paper", "--allow", OTHER_RECIPE],
        reads,
      );
      assert.deepStrictEqual(listed, [
        [
          "PUT",
          policy,
          { recipesOnly: false, allowedRecipeIds: [RECIPE, OTHER_RECIPE], revision: 3 },
        ],
      ]);
      const all = yield* sentFor(
        ["org", "recipe-policy", ORG, "--allow", "all", "--revision", "2"],
        reads,
      );
      assert.deepStrictEqual(all, [
        ["PUT", policy, { recipesOnly: false, allowedRecipeIds: null, revision: 2 }],
      ]);
      const none = yield* sentFor(["org", "recipe-policy", ORG, "--allow", "none"], reads);
      assert.deepStrictEqual(none, [
        ["PUT", policy, { recipesOnly: false, allowedRecipeIds: [], revision: 3 }],
      ]);
      for (const argv of [
        ["--allow", "vanilla"],
        ["--allow", "all", "--allow", "paper"],
      ]) {
        const fake = answering({}, reads);
        const ran = yield* alloco(["org", "recipe-policy", ORG, ...argv], fake);
        assert.strictEqual(ran.code, EXIT.invalid, argv.join(" "));
        assert.deepStrictEqual(writes(fake.sent), []);
      }
      const shown = yield* alloco(["org", "recipe-policy", ORG], answering({}, reads));
      assert.deepStrictEqual(shown.out, ["recipes only:    no", `allowed recipes: ${RECIPE}`]);
    }),
  );

  it.effect("sends domain DNS flags and direct domains as their payloads", () =>
    Effect.gen(function* () {
      const claimed = yield* sentFor([
        "domain",
        "claim",
        "--unit",
        UNIT,
        "play.example.com",
        "--port",
        PORT,
        "--dns",
        INTEGRATION,
        "--provision-dns",
        "--no-proxied",
      ]);
      assert.deepStrictEqual(claimed, [
        [
          "POST",
          `/v1/units/${UNIT}/domains`,
          {
            portId: PORT,
            hostname: "play.example.com",
            dnsIntegrationId: INTEGRATION,
            provisionDns: true,
            proxied: false,
          },
        ],
      ]);
      const updated = yield* sentFor(
        ["domain", "update", DOMAIN, "--no-provision-dns"],
        parent(DOMAIN, UNIT),
      );
      assert.deepStrictEqual(updated, [
        ["PATCH", `/v1/units/${UNIT}/domains/${DOMAIN}`, { provisionDns: false }],
      ]);
      const direct = yield* sentFor(
        ["domain", "claim", "mc.example.com", "--port", PORT, "--dns", INTEGRATION],
        parent(PORT, UNIT),
      );
      assert.deepStrictEqual(direct, [
        [
          "POST",
          `/v1/units/${UNIT}/domains`,
          { portId: PORT, hostname: "mc.example.com", dnsIntegrationId: INTEGRATION },
        ],
      ]);
      const panel = yield* sentFor([
        "gateway",
        "panel-hostname",
        "panel.example.com",
        "--dns",
        INTEGRATION,
        "--origin-lock",
      ]);
      const unproxied = yield* sentFor([
        "gateway",
        "panel-hostname",
        "panel.example.com",
        "--dns",
        "none",
      ]);
      const renamed = yield* sentFor(["gateway", "panel-hostname", "admin.example.com"]);
      assert.deepStrictEqual(
        [...panel, ...unproxied, ...renamed],
        [
          [
            "PUT",
            "/v1/node/gateway/panel-hostname",
            { hostname: "panel.example.com", dnsIntegrationId: INTEGRATION, originLock: true },
          ],
          [
            "PUT",
            "/v1/node/gateway/panel-hostname",
            { hostname: "panel.example.com", dnsIntegrationId: null },
          ],
          ["PUT", "/v1/node/gateway/panel-hostname", { hostname: "admin.example.com" }],
        ],
      );
      const released = yield* sentFor(["domain", "release", DOMAIN], parent(DOMAIN, UNIT));
      assert.deepStrictEqual(released, [
        ["DELETE", `/v1/units/${UNIT}/domains/${DOMAIN}`, undefined],
      ]);
      const asked = answering({});
      const deleted = yield* alloco(["domain", "delete", DOMAIN], asked);
      assert.notStrictEqual(deleted.code, EXIT.ok, "a domain is released, not deleted");
      const gone = yield* alloco(["dns-name", "list", "--unit", UNIT], asked);
      assert.notStrictEqual(gone.code, EXIT.ok, "the dns-name command is gone");
      assert.deepStrictEqual(asked.sent, []);
    }),
  );

  it.effect("finds the parent a route needs from the ID it acts on", () =>
    Effect.gen(function* () {
      const reads = {
        ...parent(INTEGRATION, ORG),
        ...parent(POLICY, ORG),
        ...parent(FILE, UNIT),
        ...parent(RANGE, ORG),
        ...parent(RUN, UNIT),
        ...parent(ROLE, ORG),
        [`/v1/orgs/${ORG}/integrations`]: { cursor: CURSOR, integrations: [INTEGRATION_WIRE] },
      };
      const renamed = yield* sentFor(["integration", "update", INTEGRATION, "--name", "x"], reads);
      assert.deepStrictEqual(renamed, [
        ["PATCH", `/v1/orgs/${ORG}/integrations/${INTEGRATION}`, { name: "x", revision: 1 }],
      ]);
      const removed = [
        yield* sentFor(["integration", "delete", INTEGRATION], reads),
        yield* sentFor(["managed-file", "delete", FILE, "--revision", "2"], reads),
        yield* sentFor(["org", "port-range", "release", RANGE], reads),
        yield* sentFor(["role", "delete", ROLE], reads),
      ];
      assert.deepStrictEqual(
        removed.flat().map(([method, path]) => `${String(method)} ${String(path)}`),
        [
          `DELETE /v1/orgs/${ORG}/integrations/${INTEGRATION}`,
          `DELETE /v1/units/${UNIT}/managed-files/${FILE}?revision=2`,
          `DELETE /v1/orgs/${ORG}/port-ranges/${RANGE}`,
          `DELETE /v1/orgs/${ORG}/roles/${ROLE}`,
        ],
      );
      const logs = answering({}, reads);
      yield* alloco(["unit", "run", "logs", RUN], logs);
      assert.include(
        logs.sent.map((one) => one.path),
        `/v1/units/${UNIT}/runs/${RUN}/logs`,
      );
    }),
  );

  it.effect("asks for the organisation of a built-in role's copy", () =>
    Effect.gen(function* () {
      const fake = answering({});
      const ran = yield* alloco(
        ["role", "duplicate", Access.OPERATOR_ROLE_ID, "--name", "Mine"],
        fake,
      );
      assert.strictEqual(ran.code, EXIT.invalid);
      assert.deepStrictEqual(fake.sent, []);
      const copied = yield* sentFor([
        "role",
        "duplicate",
        Access.OPERATOR_ROLE_ID,
        "--name",
        "Mine",
        "--org",
        ORG,
      ]);
      assert.deepStrictEqual(copied, [
        ["POST", `/v1/orgs/${ORG}/roles/${Access.OPERATOR_ROLE_ID}/duplicate`, { name: "Mine" }],
      ]);
    }),
  );

  it.effect("refuses a scope given twice, or not at all", () =>
    Effect.gen(function* () {
      for (const argv of [
        ["member", "list"],
        ["member", "list", "--org", ORG, "--unit", UNIT],
        ["history", "list"],
        ["operation", "list", "--node", "--org", ORG],
      ]) {
        const fake = answering({});
        const ran = yield* alloco(argv, fake);
        assert.strictEqual(ran.code, EXIT.invalid, argv.join(" "));
        assert.deepStrictEqual(fake.sent, []);
      }
      for (const [argv, query] of [
        [["history", "list", "--project", PROJECT], `scope=project%3A${PROJECT}`],
        [["history", "list", "--node"], "scope=node"],
        [
          ["history", "list", "--project", PROJECT, "--category", "domains", "--search", "demo"],
          "category=domains&search=demo",
        ],
      ] as const) {
        const fake = answering({});
        yield* alloco(argv, fake);
        assert.include(fake.sent[0]?.path ?? "", query);
      }
    }),
  );

  it.effect("exits with the usage error a request raised, not as an unreadable answer", () =>
    Effect.gen(function* () {
      const fake = answering({}, { ...ORG_READ, ...RECIPES_READ });
      const ran = yield* alloco(["org", "recipe-policy", ORG, "--allow", "vanilla"], fake);
      assert.strictEqual(ran.code, EXIT.invalid);
      assert.deepStrictEqual(ran.err, ['error: no recipe has the slug "vanilla"']);
      assert.deepStrictEqual(writes(fake.sent), []);
    }),
  );
});
