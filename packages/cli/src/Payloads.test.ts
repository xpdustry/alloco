/**
 * What the CLI sends for what it was given: secrets only from a file, stdin, or the environment
 * and never printed back, inputs from stdin, and flags mapped onto the contract's payloads.
 */
import { Access } from "@alloco/contract";
import { assert, describe, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";

import { EXIT } from "./CliErrors.ts";
import { alloco, PROJECT, UNIT, CURSOR, node, type Sent } from "./TestApi.ts";

const ORG = "org_01m83gn9e8ef7bz15dxksj99sv";
const PERSON = "per_01m83gn9e8ef7bz15dxksj99sv";
const PORT = "prt_01m83gn9e8ef7bz15dxksj99sv";
const POLICY = "bpl_01m83gn9e8ef7bz15dxksj99sv";
const INTEGRATION = "int_01m83gn9e8ef7bz15dxksj99sv";
const DOMAIN = "dom_01m83gn9e8ef7bz15dxksj99sv";
const FILE = "mfl_01m83gn9e8ef7bz15dxksj99sv";
const RANGE = "rng_01m83gn9e8ef7bz15dxksj99sv";
const VOLUME = "vol_01m83gn9e8ef7bz15dxksj99sv";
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
  discord: null,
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
        builtIn: false,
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

/** These examples use single-word arguments. Check every write, ignoring revision and parent reads. */
const expectWrite = Effect.fn("Payloads.expectWrite")(function* (
  command: string,
  route: string,
  body: unknown,
  reads: Readonly<Record<string, unknown>> = {},
) {
  const { sent } = yield* alloco(command.split(" "), answering({}, reads));
  assert.deepStrictEqual(
    writes(sent).map((one) => [`${one.method} ${one.path}`, one.body]),
    [[route, body]],
    command,
  );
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
      assert.include(ran.err.join("\n"), "missing: a person signed in, not a token");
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
      yield* expectWrite(
        `role create --org ${ORG} --name Console --permission console.send`,
        `POST /v1/orgs/${ORG}/roles`,
        {
          name: "Console",
          permissions: ["console.send"],
        },
      );
      yield* expectWrite(
        `member grant ${PERSON} Operator --project ${PROJECT}`,
        "POST /v1/memberships",
        { personId: PERSON, scope: `project:${PROJECT}`, roleId: Access.OPERATOR_ROLE_ID },
      );
      const patches = `/v1/units/${UNIT}/key-patches`;
      yield* expectWrite(
        `key-patch set --unit ${UNIT} /data/server.properties --format properties ` +
          '--entry max-players=20 --entry pvp=true --entry level-seed="20" --entry motd=a=b',
        `PUT ${patches}`,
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
        { [patches]: { cursor: CURSOR, patches: [] } },
      );
      yield* expectWrite(
        `port edit ${PORT} --host-port none`,
        `PATCH /v1/units/${UNIT}/ports/${PORT}`,
        { hostPort: null },
        parent(PORT, UNIT),
      );
      yield* expectWrite(
        `org port-range set 25565 27000-27010 --org ${ORG}`,
        `PUT /v1/orgs/${ORG}/port-ranges`,
        {
          ranges: [
            { fromPort: 25565, toPort: 25565 },
            { fromPort: 27000, toPort: 27010 },
          ],
          revision: 3,
        },
        ORG_READ,
      );
      yield* expectWrite(
        `backup policy create --org ${ORG} --name nightly --keep last=3 --keep daily=7`,
        `POST /v1/orgs/${ORG}/backup-policies`,
        { name: "nightly", tiers: { last: 3, daily: 7 }, destination: { kind: "local" } },
      );
      for (const [policy, sent] of [
        ["not-needed", { backupPolicyId: null, backupsSkipped: "not_needed" }],
        ["elsewhere", { backupPolicyId: null, backupsSkipped: "elsewhere" }],
        ["none", { backupPolicyId: null, backupsSkipped: null }],
        [POLICY, { backupPolicyId: POLICY, backupsSkipped: null }],
      ] as const) {
        yield* expectWrite(
          `volume backup-policy ${VOLUME} ${policy} --revision 2`,
          `PUT /v1/volumes/${VOLUME}/backup-policy`,
          { ...sent, revision: 2 },
        );
      }
    }),
  );

  it.effect("replaces only the half of a recipe policy it is given, resolving slugs", () =>
    Effect.gen(function* () {
      const reads = { ...ORG_READ, ...RECIPES_READ };
      for (const [flags, recipesOnly, allowedRecipeIds, revision] of [
        ["--recipes-only", true, [RECIPE], 3],
        [`--allow paper --allow ${OTHER_RECIPE}`, false, [RECIPE, OTHER_RECIPE], 3],
        ["--allow all --revision 2", false, null, 2],
        ["--allow none", false, [], 3],
      ] as const) {
        yield* expectWrite(
          `org recipe-policy ${ORG} ${flags}`,
          `PUT /v1/orgs/${ORG}/recipe-policy`,
          { recipesOnly, allowedRecipeIds, revision },
          reads,
        );
      }
      const invalid = yield* alloco(
        ["org", "recipe-policy", ORG, "--allow", "all", "--allow", "paper"],
        answering({}, reads),
      );
      assert.strictEqual(invalid.code, EXIT.invalid);
      assert.deepStrictEqual(writes(invalid.sent), []);
      const shown = yield* alloco(["org", "recipe-policy", ORG], answering({}, reads));
      assert.deepStrictEqual(shown.out, ["recipes only:    no", `allowed recipes: ${RECIPE}`]);
    }),
  );

  it.effect("sends domain DNS flags and direct domains as their payloads", () =>
    Effect.gen(function* () {
      const domains = `/v1/units/${UNIT}/domains`;
      yield* expectWrite(
        `domain claim --unit ${UNIT} play.example.com --port ${PORT} --dns ${INTEGRATION} --provision-dns --no-proxied`,
        `POST ${domains}`,
        {
          portId: PORT,
          hostname: "play.example.com",
          dnsIntegrationId: INTEGRATION,
          provisionDns: true,
          proxied: false,
        },
      );
      yield* expectWrite(
        `domain update ${DOMAIN} --no-provision-dns`,
        `PATCH ${domains}/${DOMAIN}`,
        { provisionDns: false },
        parent(DOMAIN, UNIT),
      );
      yield* expectWrite(
        `domain claim mc.example.com --port ${PORT} --dns ${INTEGRATION}`,
        `POST ${domains}`,
        { portId: PORT, hostname: "mc.example.com", dnsIntegrationId: INTEGRATION },
        parent(PORT, UNIT),
      );
      const panel = "PUT /v1/node/gateway/panel-hostname";
      yield* expectWrite(
        `gateway panel-hostname panel.example.com --dns ${INTEGRATION} --origin-lock`,
        panel,
        { hostname: "panel.example.com", dnsIntegrationId: INTEGRATION, originLock: true },
      );
      yield* expectWrite("gateway panel-hostname panel.example.com --dns none", panel, {
        hostname: "panel.example.com",
        dnsIntegrationId: null,
      });
      yield* expectWrite("gateway panel-hostname admin.example.com", panel, {
        hostname: "admin.example.com",
      });
      yield* expectWrite(
        `domain release ${DOMAIN}`,
        `DELETE ${domains}/${DOMAIN}`,
        undefined,
        parent(DOMAIN, UNIT),
      );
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
      yield* expectWrite(
        `integration update ${INTEGRATION} --name x`,
        `PATCH /v1/orgs/${ORG}/integrations/${INTEGRATION}`,
        { name: "x", revision: 1 },
        reads,
      );
      yield* expectWrite(
        `integration update ${INTEGRATION} --starts-and-stops on --deploys off`,
        `PATCH /v1/orgs/${ORG}/integrations/${INTEGRATION}`,
        { discord: { startsAndStops: true, deploys: false }, revision: 1 },
        reads,
      );
      yield* expectWrite(
        `integration update ${INTEGRATION} --ping-user 1188000000000000010 --ping-user 1188000000000000011`,
        `PATCH /v1/orgs/${ORG}/integrations/${INTEGRATION}`,
        {
          discord: { pingUsers: ["1188000000000000010", "1188000000000000011"] },
          revision: 1,
        },
        reads,
      );
      yield* expectWrite(
        `integration update ${INTEGRATION} --clear-pings`,
        `PATCH /v1/orgs/${ORG}/integrations/${INTEGRATION}`,
        { discord: { pingUsers: [], pingRoles: [] }, revision: 1 },
        reads,
      );
      yield* expectWrite(
        `integration update ${INTEGRATION} --clear-pings --ping-role 1188000000000000020`,
        `PATCH /v1/orgs/${ORG}/integrations/${INTEGRATION}`,
        { discord: { pingUsers: [], pingRoles: ["1188000000000000020"] }, revision: 1 },
        reads,
      );
      yield* expectWrite(
        `integration test ${INTEGRATION}`,
        `POST /v1/orgs/${ORG}/integrations/${INTEGRATION}/test`,
        undefined,
        { ...reads, [`/v1/orgs/${ORG}/integrations/${INTEGRATION}/test`]: INTEGRATION_WIRE },
      );
      for (const [command, path] of [
        [`integration delete ${INTEGRATION}`, `/v1/orgs/${ORG}/integrations/${INTEGRATION}`],
        [
          `managed-file delete ${FILE} --revision 2`,
          `/v1/units/${UNIT}/managed-files/${FILE}?revision=2`,
        ],
        [`org port-range release ${RANGE}`, `/v1/orgs/${ORG}/port-ranges/${RANGE}`],
        [`role delete ${ROLE}`, `/v1/orgs/${ORG}/roles/${ROLE}`],
      ] as const)
        yield* expectWrite(command, `DELETE ${path}`, undefined, reads);
      const logs = answering({}, reads);
      yield* alloco(["unit", "logs", UNIT, RUN], logs);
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
      yield* expectWrite(
        `role duplicate ${Access.OPERATOR_ROLE_ID} --name Mine --org ${ORG}`,
        `POST /v1/orgs/${ORG}/roles/${Access.OPERATOR_ROLE_ID}/duplicate`,
        { name: "Mine" },
      );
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
