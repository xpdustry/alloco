/**
 * What the CLI sends for what it was given: secrets only from a file, stdin, or the environment
 * and never printed back, inputs from stdin, and flags mapped onto the contract's payloads.
 */
import { Access } from "@alloco/contract";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { EXIT } from "./CliErrors.ts";
import {
  alloco,
  answering,
  CURSOR,
  IDS,
  integrationJson,
  node,
  orgJson,
  parentRead,
  recipeJson,
  writes,
} from "./TestApi.ts";

const SECRET = "cf-token-do-not-print";
const ORG_READ = { [`/v1/orgs/${IDS.org}`]: { cursor: CURSOR, organisation: orgJson() } };
const RECIPES_READ = { "/v1/recipes": { cursor: CURSOR, recipes: [recipeJson()] } };
const CREATE_INTEGRATION = [
  "integration",
  "create",
  "--org",
  IDS.org,
  "--name",
  "dns",
  "--kind",
  "cloudflare",
  "--address",
  "example.com",
];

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
      const wire = integrationJson();
      const expected = {
        name: "dns",
        kind: "cloudflare",
        address: "example.com",
        credential: SECRET,
      };
      for (const [args, opts] of [
        [["--credential-file", "-", "--json"], { stdin: `${SECRET}\n` }],
        [["--credential-env", "CF_TOKEN"], { env: { CF_TOKEN: SECRET } }],
      ] as const) {
        const fake = answering(wire);
        const ran = yield* alloco([...CREATE_INTEGRATION, ...args], fake, opts);
        assert.strictEqual(ran.code, EXIT.ok);
        assert.deepStrictEqual(fake.sent[0]?.body, expected);
        assert.notInclude([...ran.out, ...ran.err].join("\n"), SECRET);
      }
    }),
  );

  it.effect("takes no secret on the command line, and sends nothing when given one", () =>
    Effect.gen(function* () {
      const fake = answering({});
      const flagged = yield* alloco([...CREATE_INTEGRATION, "--credential", SECRET], fake);
      assert.strictEqual(flagged.code, EXIT.invalid);
      assert.notInclude([...flagged.out, ...flagged.err].join("\n"), SECRET);
      const positional = yield* alloco(
        ["variable", "set", "--project", IDS.project, "RCON_PASSWORD", SECRET, "--secret"],
        fake,
      );
      assert.strictEqual(positional.code, EXIT.invalid);
      assert.include(positional.err.join("\n"), "never goes on the command line");
      assert.deepStrictEqual(fake.sent, []);
    }),
  );

  it.effect("sets a secret from the environment and refuses token reveal", () =>
    Effect.gen(function* () {
      const variables = `/v1/projects/${IDS.project}/variables`;
      const fake = answering([], { [variables]: { cursor: CURSOR, variables: [] } }, 200);
      const ran = yield* alloco(
        [
          "variable",
          "set",
          "--project",
          IDS.project,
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

      const denied = yield* alloco(
        ["variable", "reveal", "--unit", IDS.unit, "RCON_PASSWORD"],
        node(() => ({
          status: 403,
          json: {
            type: "https://alloco.dev/problems/forbidden",
            title: "Forbidden",
            status: 403,
            missing: [{ kind: "person" }],
          },
        })),
      );
      assert.strictEqual(denied.code, EXIT.denied);
      assert.include(denied.err.join("\n"), "missing: a person signed in, not a token");
      assert.deepStrictEqual(denied.out, []);
    }),
  );

  it.effect("reads recipe YAML from stdin and maps flags onto each group's payload", () =>
    Effect.gen(function* () {
      const yaml = "name: Paper\nimage: eclipse-temurin:21\n";
      const recipeFake = answering({});
      yield* alloco(["recipe", "create", "--slug", "paper", "--name", "Paper", "-"], recipeFake, {
        stdin: yaml,
      });
      assert.deepStrictEqual(recipeFake.sent[0]?.body, { slug: "paper", name: "Paper", yaml });

      const patches = `/v1/units/${IDS.unit}/key-patches`;
      const domains = `/v1/units/${IDS.unit}/domains`;
      const panel = "PUT /v1/node/gateway/panel-hostname";
      const parentReads = {
        ...parentRead(IDS.integration, IDS.org),
        ...parentRead(IDS.policy, IDS.org),
        ...parentRead(IDS.file, IDS.unit),
        ...parentRead(IDS.range, IDS.org),
        ...parentRead(IDS.run, IDS.unit),
        ...parentRead(IDS.role, IDS.org),
        ...parentRead(IDS.port, IDS.unit),
        ...parentRead(IDS.domain, IDS.unit),
        [`/v1/orgs/${IDS.org}/integrations`]: { cursor: CURSOR, integrations: [integrationJson()] },
        [`/v1/orgs/${IDS.org}/integrations/${IDS.integration}/test`]: integrationJson(),
        [patches]: { cursor: CURSOR, patches: [] },
        ...ORG_READ,
        ...RECIPES_READ,
      };

      const cases: ReadonlyArray<readonly [string, string, unknown]> = [
        [
          `role create --org ${IDS.org} --name Console --permission console.send`,
          `POST /v1/orgs/${IDS.org}/roles`,
          { name: "Console", permissions: ["console.send"] },
        ],
        [
          `member grant ${IDS.person} Operator --project ${IDS.project}`,
          "POST /v1/memberships",
          {
            personId: IDS.person,
            scope: `project:${IDS.project}`,
            roleId: Access.OPERATOR_ROLE_ID,
          },
        ],
        [
          `key-patch set --unit ${IDS.unit} /data/server.properties --format properties --entry max-players=20 --entry pvp=true --entry level-seed="20" --entry motd=a=b`,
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
        ],
        [
          `port edit ${IDS.port} --host-port none`,
          `PATCH /v1/units/${IDS.unit}/ports/${IDS.port}`,
          { hostPort: null },
        ],
        [
          `org port-range set 25565 27000-27010 --org ${IDS.org}`,
          `PUT /v1/orgs/${IDS.org}/port-ranges`,
          {
            ranges: [
              { fromPort: 25565, toPort: 25565 },
              { fromPort: 27000, toPort: 27010 },
            ],
            revision: 3,
          },
        ],
        [
          `backup policy create --org ${IDS.org} --name nightly --keep last=3 --keep daily=7`,
          `POST /v1/orgs/${IDS.org}/backup-policies`,
          { name: "nightly", tiers: { last: 3, daily: 7 }, destination: { kind: "local" } },
        ],
        [
          `volume backup-policy ${IDS.volume} not-needed --revision 2`,
          `PUT /v1/volumes/${IDS.volume}/backup-policy`,
          { backupPolicyId: null, backupsSkipped: "not_needed", revision: 2 },
        ],
        [
          `volume backup-policy ${IDS.volume} elsewhere --revision 2`,
          `PUT /v1/volumes/${IDS.volume}/backup-policy`,
          { backupPolicyId: null, backupsSkipped: "elsewhere", revision: 2 },
        ],
        [
          `volume backup-policy ${IDS.volume} none --revision 2`,
          `PUT /v1/volumes/${IDS.volume}/backup-policy`,
          { backupPolicyId: null, backupsSkipped: null, revision: 2 },
        ],
        [
          `volume backup-policy ${IDS.volume} ${IDS.policy} --revision 2`,
          `PUT /v1/volumes/${IDS.volume}/backup-policy`,
          { backupPolicyId: IDS.policy, backupsSkipped: null, revision: 2 },
        ],
        [
          `org recipe-policy ${IDS.org} --recipes-only`,
          `PUT /v1/orgs/${IDS.org}/recipe-policy`,
          { recipesOnly: true, allowedRecipeIds: [IDS.recipe], revision: 3 },
        ],
        [
          `org recipe-policy ${IDS.org} --allow paper --allow ${IDS.recipe2}`,
          `PUT /v1/orgs/${IDS.org}/recipe-policy`,
          { recipesOnly: false, allowedRecipeIds: [IDS.recipe, IDS.recipe2], revision: 3 },
        ],
        [
          `org recipe-policy ${IDS.org} --allow all --revision 2`,
          `PUT /v1/orgs/${IDS.org}/recipe-policy`,
          { recipesOnly: false, allowedRecipeIds: null, revision: 2 },
        ],
        [
          `org recipe-policy ${IDS.org} --allow none`,
          `PUT /v1/orgs/${IDS.org}/recipe-policy`,
          { recipesOnly: false, allowedRecipeIds: [], revision: 3 },
        ],
        [
          `domain claim --unit ${IDS.unit} play.example.com --port ${IDS.port} --dns ${IDS.integration} --provision-dns --no-proxied`,
          `POST ${domains}`,
          {
            portId: IDS.port,
            hostname: "play.example.com",
            dnsIntegrationId: IDS.integration,
            provisionDns: true,
            proxied: false,
          },
        ],
        [
          `domain update ${IDS.domain} --no-provision-dns`,
          `PATCH ${domains}/${IDS.domain}`,
          { provisionDns: false },
        ],
        [
          `domain claim mc.example.com --port ${IDS.port} --dns ${IDS.integration}`,
          `POST ${domains}`,
          { portId: IDS.port, hostname: "mc.example.com", dnsIntegrationId: IDS.integration },
        ],
        [
          `gateway panel-hostname panel.example.com --dns ${IDS.integration} --origin-lock`,
          panel,
          { hostname: "panel.example.com", dnsIntegrationId: IDS.integration, originLock: true },
        ],
        [
          "gateway panel-hostname panel.example.com --dns none",
          panel,
          { hostname: "panel.example.com", dnsIntegrationId: null },
        ],
        ["gateway panel-hostname admin.example.com", panel, { hostname: "admin.example.com" }],
        [`domain release ${IDS.domain}`, `DELETE ${domains}/${IDS.domain}`, undefined],
        [
          `integration update ${IDS.integration} --name x`,
          `PATCH /v1/orgs/${IDS.org}/integrations/${IDS.integration}`,
          { name: "x", revision: 1 },
        ],
        [
          `integration update ${IDS.integration} --starts-and-stops on --deploys off`,
          `PATCH /v1/orgs/${IDS.org}/integrations/${IDS.integration}`,
          { discord: { startsAndStops: true, deploys: false }, revision: 1 },
        ],
        [
          `integration update ${IDS.integration} --ping-user 1188000000000000010 --ping-user 1188000000000000011`,
          `PATCH /v1/orgs/${IDS.org}/integrations/${IDS.integration}`,
          { discord: { pingUsers: ["1188000000000000010", "1188000000000000011"] }, revision: 1 },
        ],
        [
          `integration update ${IDS.integration} --clear-pings`,
          `PATCH /v1/orgs/${IDS.org}/integrations/${IDS.integration}`,
          { discord: { pingUsers: [], pingRoles: [] }, revision: 1 },
        ],
        [
          `integration update ${IDS.integration} --clear-pings --ping-role 1188000000000000020`,
          `PATCH /v1/orgs/${IDS.org}/integrations/${IDS.integration}`,
          { discord: { pingUsers: [], pingRoles: ["1188000000000000020"] }, revision: 1 },
        ],
        [
          `integration test ${IDS.integration}`,
          `POST /v1/orgs/${IDS.org}/integrations/${IDS.integration}/test`,
          undefined,
        ],
        [
          `integration delete ${IDS.integration}`,
          `DELETE /v1/orgs/${IDS.org}/integrations/${IDS.integration}`,
          undefined,
        ],
        [
          `managed-file delete ${IDS.file} --revision 2`,
          `DELETE /v1/units/${IDS.unit}/managed-files/${IDS.file}?revision=2`,
          undefined,
        ],
        [
          `org port-range release ${IDS.range}`,
          `DELETE /v1/orgs/${IDS.org}/port-ranges/${IDS.range}`,
          undefined,
        ],
        [`role delete ${IDS.role}`, `DELETE /v1/orgs/${IDS.org}/roles/${IDS.role}`, undefined],
        [
          `role duplicate ${Access.OPERATOR_ROLE_ID} --name Mine --org ${IDS.org}`,
          `POST /v1/orgs/${IDS.org}/roles/${Access.OPERATOR_ROLE_ID}/duplicate`,
          { name: "Mine" },
        ],
      ];
      for (const [cmd, route, body] of cases) yield* expectWrite(cmd, route, body, parentReads);

      const shown = yield* alloco(["org", "recipe-policy", IDS.org], answering({}, parentReads));
      assert.deepStrictEqual(shown.out, ["recipes only:    no", `allowed recipes: ${IDS.recipe}`]);

      const logs = answering({}, parentReads);
      yield* alloco(["unit", "logs", IDS.unit, IDS.run], logs);
      assert.include(
        logs.sent.map((one) => one.path),
        `/v1/units/${IDS.unit}/runs/${IDS.run}/logs`,
      );

      for (const [argv, query] of [
        [["history", "list", "--project", IDS.project], `scope=project%3A${IDS.project}`],
        [["history", "list", "--node"], "scope=node"],
        [
          [
            "history",
            "list",
            "--project",
            IDS.project,
            "--category",
            "domains",
            "--search",
            "demo",
          ],
          "category=domains&search=demo",
        ],
      ] as const) {
        const fake = answering({});
        yield* alloco(argv, fake);
        assert.include(fake.sent[0]?.path ?? "", query);
      }
    }),
  );

  it.effect(
    "refuses invalid scopes, built-in role copies without org, and unknown recipe slugs",
    () =>
      Effect.gen(function* () {
        const reads = { ...ORG_READ, ...RECIPES_READ };
        for (const argv of [
          ["org", "recipe-policy", IDS.org, "--allow", "all", "--allow", "paper"],
          ["domain", "delete", IDS.domain],
          ["dns-name", "list", "--unit", IDS.unit],
          ["role", "duplicate", Access.OPERATOR_ROLE_ID, "--name", "Mine"],
          ["member", "list"],
          ["member", "list", "--org", IDS.org, "--unit", IDS.unit],
          ["history", "list"],
          ["operation", "list", "--node", "--org", IDS.org],
        ]) {
          const fake = answering({}, reads);
          const ran = yield* alloco(argv, fake);
          assert.notStrictEqual(ran.code, EXIT.ok, argv.join(" "));
          assert.deepStrictEqual(writes(fake.sent), []);
        }

        const unknown = yield* alloco(
          ["org", "recipe-policy", IDS.org, "--allow", "vanilla"],
          answering({}, reads),
        );
        assert.strictEqual(unknown.code, EXIT.invalid);
        assert.deepStrictEqual(unknown.err, ['error: no recipe has the slug "vanilla"']);
      }),
  );
});
