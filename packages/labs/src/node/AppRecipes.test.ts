import { Catalog, type Ids } from "@alloco/contract";
import { envLines } from "@alloco/runtime/engine/ContainerPolicy.ts";
import { FakeHostControl } from "@alloco/runtime/host/FakeHost.ts";
import * as TestAccess from "@alloco/server/access/TestAccess.ts";
import { refused, bodyAs } from "@alloco/server/api/TestHttp.ts";
import * as TestStore from "@alloco/server/store/TestStore.ts";
import { NodeProbe } from "@alloco/server/system/NodeProbe.ts";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";

import {
  booted,
  created,
  edited,
  powered,
  IMAGE,
  type Node,
  recipeOf,
  setUp,
  unitOf,
  volumeIn,
  onNode,
  journal,
  revise,
  serversMade,
} from "#TestNode.ts";

/** A database as software recipes declare one: the image decides its command and directory. */
const DATABASE = `
slug: db
name: Database
kind: app
runtime:
  image: ${IMAGE}
  user: { uid: 1000, gid: 1000 }
  stopSignal: SIGINT
ports:
  - { name: sql, containerPort: 5432 }
  - { name: web, containerPort: 8080, exposure: http }
volumes:
  - { name: data, target: /var/lib/postgresql }
variables:
  POSTGRES_PASSWORD: { secret: true, generate: { length: 32 } }
readiness: { type: tcp, port: 5432 }
`;

const database = (node: Node, revision: Ids.RecipeRevisionId, extra: object = {}) => ({
  name: "db",
  kind: "app",
  recipeRevisionId: revision,
  mounts: [{ volumeId: node.volume.id, target: "/var/lib/postgresql" }],
  start: true,
  ...extra,
});

/** That the server's own row for `key` is `expected`: its kind, and whether its value is sealed. */
const ownRowIs = Effect.fn("ownRowIs")(function* (
  unit: Ids.UnitId,
  key: string,
  expected: ReadonlyArray<ReadonlyArray<string | number>>,
) {
  const rows =
    yield* TestAccess.select`SELECT kind, value IS NULL FROM variable WHERE unit_id = ${unit} AND key = ${key}`;
  assert.deepStrictEqual(rows, expected);
});

const reveal = (node: Node, unit: Ids.UnitId, key: string) =>
  node.send
    .post(`/api/units/${unit}/variables/${key}/reveal`, node.cookie)
    .pipe(bodyAs(Catalog.RevealedSecret));

const IPV4_ONLY = DATABASE.replace("stopSignal: SIGINT", "stopSignal: SIGINT\n  ipv4Only: true");
const DISABLE_IPV6 = "net.ipv6.conf.all.disable_ipv6";

const GENERATED = /^POSTGRES_PASSWORD=([A-Za-z0-9]{32})$/u;

const passwordOf = (env: ReadonlyArray<string>) =>
  Arr.findFirst(env, (line) => GENERATED.test(line)).pipe((found) =>
    found._tag === "Some" ? found.value.replace("POSTGRES_PASSWORD=", "") : undefined,
  );

layer(TestStore.platform, { buildPerTest: true })("labs/node/App recipes", (it) => {
  it.effect("runs an app recipe on the image's own command, stop signal and readiness", () =>
    onNode(function* (node) {
      const revision = yield* recipeOf(node, { slug: "db", name: "Database", yaml: DATABASE });
      const unit = yield* created(node, database(node, revision));

      assert.strictEqual(unit.kind, "app");
      const process = unit.config?.process;
      assert.isNull(process?.cmd);
      assert.isNull(process?.workingDir);
      assert.deepStrictEqual(process?.readiness, { type: "tcp", port: 5432 });
      const [server] = yield* serversMade;
      assert.isUndefined(server?.resolved.process.cmd);
      assert.isUndefined(server?.resolved.process.workingDir);
      assert.strictEqual(server?.resolved.process.stopSignal, "SIGINT");

      const ports = yield* node.send
        .get(`/api/units/${unit.id}/ports`, node.cookie)
        .pipe(bodyAs(Catalog.PortList));
      assert.deepStrictEqual(
        Arr.map(ports.ports, (port) => [port.containerPort, port.http]),
        [
          [5432, false],
          [8080, true],
        ],
      );
    }),
  );

  it.effect(
    "turns IPv6 off inside a recipe server that listens on IPv4 only, and keeps it through an edit",
    () =>
      booted(
        Effect.gen(function* () {
          const host = yield* FakeHostControl;
          yield* host.setProbe({ ipv6: { addresses: ["2001:db8::24"], defaultRoute: true } });
          yield* (yield* NodeProbe).runSystem;
          const node = yield* setUp();
          const only = yield* recipeOf(node, { slug: "db", name: "Database", yaml: IPV4_ONLY });
          const made = yield* created(node, database(node, only));
          const plain = yield* recipeOf(node, { slug: "db2", name: "Plain", yaml: DATABASE });
          const data = yield* volumeIn(node, node.project.id, "data2");
          const mounts = [{ volumeId: data.id, target: "/var/lib/postgresql" }];
          yield* created(node, database(node, plain, { name: "db2", mounts }));
          const [first, second] = yield* serversMade;
          assert.strictEqual(first?.resolved.sysctls?.[DISABLE_IPV6], "1", "IPv6 is off");
          assert.notProperty(second?.resolved.sysctls ?? {}, DISABLE_IPV6);

          // The process sent back as the API shows it, with new limits: nothing to restart for.
          const process = made.config?.process;
          assert.isDefined(process);
          const after = yield* edited(node, made.id, {
            process: { image: process?.image, cmd: process?.cmd, user: process?.user },
            limits: { ...made.limits, cpuMillis: made.limits.cpuMillis + 500 },
          });
          assert.isFalse(after.config?.pendingRestart, "the process is the same");
          const saved =
            yield* TestAccess.select`SELECT s.spec_json FROM unit u JOIN effective_spec s ON s.id = coalesce(u.desired_spec_id, u.applied_spec_id) WHERE u.id = ${made.id}`;
          assert.include(String(saved[0]?.[0]), '"ipv4Only":true', "and keeps IPv6 off");
        }),
      ),
  );

  it.effect.each([
    `managedFiles: [{ target: /var/lib/postgresql/a.conf, content: "port={{ALLOCO_PORT_SQL}}" }]`,
    `keyPatches: [{ target: /var/lib/postgresql/a.ini, format: ini, entries: [{ key: port, value: "{{ALLOCO_PORT_SQL}}" }] }]`,
  ])("makes no server that keeps private a port its recipe writes: %s", (files) =>
    onNode(function* (node) {
      const yaml = `${DATABASE}${files}\n`;
      const revision = yield* recipeOf(node, { slug: "db", name: "Database", yaml });
      const make = (extra: object) =>
        node.send.post(
          `/api/projects/${node.project.id}/units`,
          node.cookie,
          database(node, revision, extra),
        );
      const { detail } = yield* refused(make({}), 422);
      assert.include(detail, "Publish its port sql (5432/tcp).");
      const units = yield* TestAccess.select`SELECT id FROM unit`;
      assert.deepStrictEqual(units, []);
      const variables = [{ key: "ALLOCO_PORT_SQL", kind: "value", value: "5432" }];
      const made = yield* make({ variables });
      assert.strictEqual(made.status, 201, "the server's own variable stands in for the port");
    }),
  );

  it.effect("makes up each server's secret, sealed and out of the journal", () =>
    onNode(function* (node) {
      const revision = yield* recipeOf(node, { slug: "db", name: "Database", yaml: DATABASE });
      yield* created(node, database(node, revision));
      const data = yield* volumeIn(node, node.project.id, "data2");
      const mounts = [{ volumeId: data.id, target: "/var/lib/postgresql" }];
      yield* created(node, database(node, revision, { name: "db2", mounts }));

      const [first, second] = yield* serversMade;
      const one = passwordOf(first === undefined ? [] : envLines(first.resolved.process));
      const two = passwordOf(second === undefined ? [] : envLines(second.resolved.process));
      assert.isDefined(one, "a 32-character secret of letters and digits");
      assert.isDefined(two);
      assert.notStrictEqual(one, two, "each server gets its own");
      const stored = yield* TestAccess.select`
          SELECT kind, value IS NULL FROM variable WHERE key = 'POSTGRES_PASSWORD'
        `;
      assert.deepStrictEqual(stored, [
        ["secret", 1],
        ["secret", 1],
      ]);
      assert.notInclude(yield* journal, one ?? "unset");
    }),
  );

  it.effect(
    "keeps the secret a server holds when its new revision makes up another, out of the journal",
    () =>
      onNode(function* (node) {
        const first = yield* recipeOf(node, { slug: "db", name: "Database", yaml: DATABASE });
        const unit = yield* created(node, database(node, first));
        const held = TestAccess.select`
            SELECT key, kind, value IS NULL, secret_version_id FROM variable
            WHERE unit_id = ${unit.id} ORDER BY key
          `;
        const [password] = yield* held;
        const yaml = DATABASE.replace(
          "variables:\n",
          "variables:\n  ADMIN_TOKEN: { secret: true, generate: { length: 24 } }\n",
        );
        const later = yield* revise(node, unit.recipeId ?? "", yaml);
        yield* edited(node, unit.id, { recipeRevisionId: later });

        const [token, kept] = yield* held;
        assert.deepStrictEqual(token?.slice(0, 3), ["ADMIN_TOKEN", "secret", 1]);
        assert.deepStrictEqual(kept, password, "the secret it held is not made up again");
        yield* powered(node, unit.id, "restart");
        const last = (yield* serversMade).at(-1);
        const env = last === undefined ? [] : envLines(last.resolved.process);
        const made = Arr.findFirst(env, (line) => /^ADMIN_TOKEN=[A-Za-z0-9]{24}$/u.test(line));
        assert.isTrue(made._tag === "Some", "the restarted server runs on the made-up secret");
        const value = made._tag === "Some" ? made.value.slice("ADMIN_TOKEN=".length) : "unset";
        assert.notInclude(yield* journal, value);
      }),
  );

  it.effect("seals a plain value the revision it moves to declares secret", () =>
    onNode(function* (node) {
      const plain = DATABASE.replace(
        "variables:\n",
        "variables:\n  ADMIN_PASSWORD: { default: changeme }\n",
      );
      const first = yield* recipeOf(node, { slug: "db", name: "Database", yaml: plain });
      const unit = yield* created(node, database(node, first));
      yield* ownRowIs(unit.id, "ADMIN_PASSWORD", [["value", 0]]);
      const secret = plain.replace("{ default: changeme }", "{ secret: true }");
      const later = yield* revise(node, unit.recipeId ?? "", secret);

      yield* edited(node, unit.id, { recipeRevisionId: later });
      yield* ownRowIs(unit.id, "ADMIN_PASSWORD", [["secret", 1]]);
      assert.strictEqual((yield* reveal(node, unit.id, "ADMIN_PASSWORD")).value, "changeme");
    }),
  );

  it.effect("moves an app to a revision of its kind, never to one of another", () =>
    onNode(function* (node) {
      const first = yield* recipeOf(node, { slug: "db", name: "Database", yaml: DATABASE });
      const unit = yield* created(node, database(node, first));
      const recipe = unit.recipeId ?? "";
      const asGame = yield* revise(node, recipe, DATABASE.replace("kind: app", "kind: game"));
      const move = (recipeRevisionId: Ids.RecipeRevisionId) =>
        unitOf(node, unit.id).pipe(
          Effect.flatMap(({ revision }) =>
            node.send.patch(`/api/units/${unit.id}`, node.cookie, { revision, recipeRevisionId }),
          ),
        );
      const refusedMove = yield* refused(move(asGame), 422);
      assert.strictEqual(
        refusedMove.detail,
        "Database makes a game, not an app: a server keeps its kind.",
      );
      const later = yield* revise(node, recipe, DATABASE.replace("SIGINT", "SIGTERM"));
      yield* edited(node, unit.id, { recipeRevisionId: later });
      assert.strictEqual((yield* unitOf(node, unit.id)).config?.pinnedRecipeRevisionId, later);
    }),
  );
});
