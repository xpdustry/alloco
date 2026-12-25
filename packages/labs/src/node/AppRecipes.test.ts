import { Catalog, type Ids } from "@alloco/contract";
import { envLines } from "@alloco/runtime/engine/ContainerPolicy.ts";
import * as FakeEngine from "@alloco/runtime/engine/FakeEngine.ts";
import { Label } from "@alloco/runtime/engine/Labels.ts";
import { NodeArchitecture } from "@alloco/runtime/host/Architecture.ts";
import { FakeHostControl } from "@alloco/runtime/host/FakeHost.ts";
import * as TestAccess from "@alloco/server/access/TestAccess.ts";
import { as, jsonText, refused, revisionAt } from "@alloco/server/api/TestHttp.ts";
import * as BuiltinRecipes from "@alloco/server/app/BuiltinRecipes.ts";
import { PREPARATION_STEPS } from "@alloco/server/storage/VolumeProvisioner.ts";
import * as TestStore from "@alloco/server/store/TestStore.ts";
import { NodeProbe } from "@alloco/server/system/NodeProbe.ts";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import {
  booted,
  created,
  decodeAccepted,
  done,
  edited,
  game,
  powered,
  IMAGE,
  type Node,
  recipeOf,
  recipeRun,
  setUp,
  unitOf,
  volumeIn,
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

const create = (node: Node, json: unknown) =>
  node.send(`/v1/projects/${node.project.id}/units`, { method: "POST", cookie: node.cookie, json });

const serverBodies = Effect.flatMap(FakeEngine.FakeEngineControl, (control) =>
  Effect.map(control.created, (made) =>
    Arr.filter(made, ({ resolved }) => resolved.labels[Label.kind] === "server"),
  ),
);

const backUp = Effect.fn("backUp")(function* (node: Node, volume: Ids.VolumeId) {
  const sent = yield* node.send(`/v1/volumes/${volume}/backups`, {
    method: "POST",
    cookie: node.cookie,
  });
  const body = yield* jsonText(sent.json);
  assert.strictEqual(sent.status, 202, body);
  const { operationId } = yield* decodeAccepted(sent.json);
  yield* done(operationId);
});

/** What a backup of `volume` asked of the engine about the servers that write to it. */
const quiescedBy = Effect.fn("quiescedBy")(function* (node: Node, volume: Ids.VolumeId) {
  const control = yield* FakeEngine.FakeEngineControl;
  const before = (yield* control.calls).length;
  yield* backUp(node, volume);
  const calls = (yield* control.calls).slice(before);
  return Arr.filter(calls, (call) => call === "pause container" || call === "stop container");
});

/** Saves `yaml` as the next revision of `recipe`, and gives that revision's ID. */
const revise = (node: Node, recipe: string, yaml: string) =>
  revisionAt(node.send, node.cookie, `/v1/recipes/${recipe}`, "recipe").pipe(
    Effect.flatMap((revision) =>
      node.send(`/v1/recipes/${recipe}`, {
        method: "PATCH",
        cookie: node.cookie,
        json: { yaml, revision },
      }),
    ),
    Effect.flatMap((sent) => as(Catalog.Recipe)(sent.json)),
    Effect.map((made) => made.latestRevision.id),
  );

const shareSecret = Effect.fn("shareSecret")(function* (node: Node, key: string, value: string) {
  const sent = yield* node.send(`/v1/projects/${node.project.id}/variables`, {
    method: "POST",
    cookie: node.cookie,
    json: { edits: [{ op: "set", key, kind: "secret", value, revision: null }] },
  });
  const body = yield* jsonText(sent.json);
  assert.strictEqual(sent.status, 200, body);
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
  node
    .send(`/v1/units/${unit}/variables/${key}/reveal`, { method: "POST", cookie: node.cookie })
    .pipe(Effect.flatMap((sent) => as(Catalog.RevealedSecret)(sent.json)));

const WITHOUT_PASSWORD = DATABASE.replace(/variables:\n.*\n/u, "");

const IPV4_ONLY = DATABASE.replace("stopSignal: SIGINT", "stopSignal: SIGINT\n  ipv4Only: true");
const DISABLE_IPV6 = "net.ipv6.conf.all.disable_ipv6";

const GENERATED = /^POSTGRES_PASSWORD=([A-Za-z0-9]{32})$/u;

const passwordOf = (env: ReadonlyArray<string>) =>
  Arr.findFirst(env, (line) => GENERATED.test(line)).pipe((found) =>
    found._tag === "Some" ? found.value.replace("POSTGRES_PASSWORD=", "") : undefined,
  );

layer(TestStore.platform, { buildPerTest: true })("labs/node/App recipes", (it) => {
  it.effect("runs an app recipe on the image's own command, stop signal and readiness", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const revision = yield* recipeOf(node, { slug: "db", name: "Database", yaml: DATABASE });
        const unit = yield* created(node, database(node, revision));

        assert.strictEqual(unit.kind, "app");
        const process = unit.config?.process;
        assert.isNull(process?.cmd);
        assert.isNull(process?.workingDir);
        assert.deepStrictEqual(process?.readiness, { type: "tcp", port: 5432 });
        const [server] = yield* serverBodies;
        assert.isUndefined(server?.resolved.process.cmd);
        assert.isUndefined(server?.resolved.process.workingDir);
        assert.strictEqual(server?.resolved.process.stopSignal, "SIGINT");

        const ports = yield* node
          .send(`/v1/units/${unit.id}/ports`, { cookie: node.cookie })
          .pipe(Effect.flatMap((sent) => as(Catalog.PortList)(sent.json)));
        assert.deepStrictEqual(
          Arr.map(ports.ports, (port) => [port.containerPort, port.http]),
          [
            [5432, false],
            [8080, true],
          ],
        );
      }),
    ),
  );

  it.effect("runs a recipe's fixed values over the server's own variables", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const yaml = DATABASE.replace(
          "stopSignal: SIGINT",
          "stopSignal: SIGINT\n  env: { HOME: /var/lib/postgresql, LANG: C.UTF-8 }",
        );
        const revision = yield* recipeOf(node, { slug: "db", name: "Database", yaml });
        // A variable of the same name the recipe does not declare still loses to the fixed value.
        yield* created(
          node,
          database(node, revision, {
            variables: [{ key: "HOME", kind: "value", value: "/root" }],
          }),
        );
        const [server] = yield* serverBodies;
        const env = server === undefined ? [] : envLines(server.resolved.process);
        assert.include(env, "HOME=/var/lib/postgresql");
        assert.include(env, "LANG=C.UTF-8");
        assert.notInclude(env, "HOME=/root");
      }),
    ),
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
          const [first, second] = yield* serverBodies;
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

  it.effect("leaves IPv6 alone on a network without it, where the sysctl does not exist", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const only = yield* recipeOf(node, { slug: "db", name: "Database", yaml: IPV4_ONLY });
        yield* created(node, database(node, only));
        const [server] = yield* serverBodies;
        assert.notProperty(server?.resolved.sysctls ?? {}, DISABLE_IPV6);
      }),
    ),
  );

  it.effect(
    "refuses a server that keeps private a port its recipe writes, before it installs",
    () =>
      booted(
        Effect.gen(function* () {
          const node = yield* setUp();
          const yaml = `${DATABASE}managedFiles:
  - target: /var/lib/postgresql/port.conf
    content: "port={{ALLOCO_PORT_SQL}}"
`;
          const revision = yield* recipeOf(node, { slug: "db", name: "Database", yaml });
          const before = yield* TestAccess.select`SELECT count(*) FROM unit`;
          const sent = yield* create(node, database(node, revision));
          const body = yield* jsonText(sent.json);
          assert.strictEqual(sent.status, 422, body);
          assert.include(
            body,
            "Database needs its sql port (5432/tcp) published: it writes {{ALLOCO_PORT_SQL}} into its files. Publish that port.",
          );
          const after = yield* TestAccess.select`SELECT count(*) FROM unit`;
          assert.deepStrictEqual(after, before, "no server was made");
          const ran = yield* serverBodies;
          assert.lengthOf(ran, 0, "nothing ran");
        }),
      ),
  );

  it.effect("makes up each server's secret, sealed and out of the journal", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const revision = yield* recipeOf(node, { slug: "db", name: "Database", yaml: DATABASE });
        yield* created(node, database(node, revision));
        const data = yield* volumeIn(node, node.project.id, "data2");
        const mounts = [{ volumeId: data.id, target: "/var/lib/postgresql" }];
        yield* created(node, database(node, revision, { name: "db2", mounts }));

        const [first, second] = yield* serverBodies;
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
        const rows =
          yield* TestAccess.select`SELECT input_json FROM operation UNION ALL SELECT checkpoint_json FROM operation_step`;
        const journal = yield* jsonText(rows);
        assert.notInclude(journal, one ?? "unset");
      }),
    ),
  );

  it.effect("keeps a given value over a generated one", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const revision = yield* recipeOf(node, { slug: "db", name: "Database", yaml: DATABASE });
        const given = [{ key: "POSTGRES_PASSWORD", kind: "secret", value: "chosen" }];
        yield* created(node, database(node, revision, { variables: given }));
        const [server] = yield* serverBodies;
        assert.include(
          [...(server === undefined ? [] : envLines(server.resolved.process))],
          "POSTGRES_PASSWORD=chosen",
        );
      }),
    ),
  );

  it.effect("makes up a secret left empty, as one not given", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const revision = yield* recipeOf(node, { slug: "db", name: "Database", yaml: DATABASE });
        const empty = [{ key: "POSTGRES_PASSWORD", kind: "secret", value: "" }];
        yield* created(node, database(node, revision, { variables: empty }));
        const data = yield* volumeIn(node, node.project.id, "data2");
        const mounts = [{ volumeId: data.id, target: "/var/lib/postgresql" }];
        const values = { POSTGRES_PASSWORD: "" };
        yield* created(node, database(node, revision, { name: "db2", mounts, values }));
        const [first, second] = yield* serverBodies;
        assert.isDefined(
          passwordOf(first === undefined ? [] : envLines(first.resolved.process)),
          "made up for an empty variable",
        );
        assert.isDefined(
          passwordOf(second === undefined ? [] : envLines(second.resolved.process)),
          "made up for an empty install value",
        );
      }),
    ),
  );

  it.effect("leaves a secret the project sets to the project when creating a server", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        yield* shareSecret(node, "POSTGRES_PASSWORD", "shared-by-the-project");
        const revision = yield* recipeOf(node, { slug: "db", name: "Database", yaml: DATABASE });
        const unit = yield* created(node, database(node, revision));
        const [server] = yield* serverBodies;
        assert.include(
          [...(server === undefined ? [] : envLines(server.resolved.process))],
          "POSTGRES_PASSWORD=shared-by-the-project",
        );
        yield* ownRowIs(unit.id, "POSTGRES_PASSWORD", []);
      }),
    ),
  );

  it.effect(
    "makes up a secret on a move to a revision adding one, unless the project sets it",
    () =>
      booted(
        Effect.gen(function* () {
          const node = yield* setUp();
          const yaml = WITHOUT_PASSWORD;
          const first = yield* recipeOf(node, { slug: "db", name: "Database", yaml });
          const alone = yield* created(node, database(node, first));
          const data = yield* volumeIn(node, node.project.id, "data2");
          const mounts = [{ volumeId: data.id, target: "/var/lib/postgresql" }];
          const sharing = yield* created(node, database(node, first, { name: "db2", mounts }));
          const later = yield* revise(node, alone.recipeId ?? "", DATABASE);

          yield* edited(node, alone.id, { recipeRevisionId: later });
          yield* ownRowIs(alone.id, "POSTGRES_PASSWORD", [["secret", 1]]);
          assert.match(
            (yield* reveal(node, alone.id, "POSTGRES_PASSWORD")).value,
            /^[A-Za-z0-9]{32}$/u,
          );

          yield* shareSecret(node, "POSTGRES_PASSWORD", "shared-by-the-project");
          yield* edited(node, sharing.id, { recipeRevisionId: later });
          yield* ownRowIs(sharing.id, "POSTGRES_PASSWORD", []);
        }),
      ),
  );

  it.effect(
    "keeps the secret a server holds when its new revision makes up another, out of the journal",
    () =>
      booted(
        Effect.gen(function* () {
          const node = yield* setUp();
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
          const last = (yield* serverBodies).at(-1);
          const env = last === undefined ? [] : envLines(last.resolved.process);
          const made = Arr.findFirst(env, (line) => /^ADMIN_TOKEN=[A-Za-z0-9]{24}$/u.test(line));
          assert.isTrue(made._tag === "Some", "the restarted server runs on the made-up secret");
          const value = made._tag === "Some" ? made.value.slice("ADMIN_TOKEN=".length) : "unset";
          const rows =
            yield* TestAccess.select`SELECT input_json FROM operation UNION ALL SELECT checkpoint_json FROM operation_step`;
          const journal = yield* jsonText(rows);
          assert.notInclude(journal, value);
        }),
      ),
  );

  it.effect("seals a plain value the revision it moves to declares secret", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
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
    ),
  );

  it.effect("makes up a secret whose plain value was left empty before the move", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const plain = DATABASE.replace(
          "variables:\n",
          'variables:\n  ADMIN_PASSWORD: { default: "" }\n',
        );
        const first = yield* recipeOf(node, { slug: "db", name: "Database", yaml: plain });
        const unit = yield* created(node, database(node, first));
        yield* ownRowIs(unit.id, "ADMIN_PASSWORD", [["value", 0]]);
        const secret = plain.replace(
          '{ default: "" }',
          "{ secret: true, generate: { length: 40 } }",
        );
        const later = yield* revise(node, unit.recipeId ?? "", secret);

        yield* edited(node, unit.id, { recipeRevisionId: later });
        yield* ownRowIs(unit.id, "ADMIN_PASSWORD", [["secret", 1]]);
        assert.match((yield* reveal(node, unit.id, "ADMIN_PASSWORD")).value, /^[A-Za-z0-9]{40}$/u);
      }),
    ),
  );

  it.effect("rejects a move that would inherit a plain project value for a generated secret", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const plain = DATABASE.replace(
          "variables:\n",
          'variables:\n  ADMIN_PASSWORD: { default: "" }\n',
        );
        const first = yield* recipeOf(node, { slug: "db", name: "Database", yaml: plain });
        const unit = yield* created(node, database(node, first));
        const shared = yield* node.send(`/v1/projects/${node.project.id}/variables`, {
          method: "POST",
          cookie: node.cookie,
          json: {
            edits: [
              { op: "set", key: "ADMIN_PASSWORD", kind: "value", value: "shared", revision: null },
            ],
          },
        });
        assert.strictEqual(shared.status, 200);
        const later = yield* revise(
          node,
          unit.recipeId ?? "",
          plain.replace('{ default: "" }', "{ secret: true, generate: { length: 40 } }"),
        );
        const current = yield* unitOf(node, unit.id);
        const failure = yield* refused(
          node.send(`/v1/units/${unit.id}`, {
            method: "PATCH",
            cookie: node.cookie,
            json: { revision: current.revision, recipeRevisionId: later },
          }),
          422,
        );
        assert.include(
          failure.detail,
          "ADMIN_PASSWORD must be stored as a secret (the project's value)",
        );
        yield* ownRowIs(unit.id, "ADMIN_PASSWORD", [["value", 0]]);
      }),
    ),
  );

  it.effect("refuses a server of another kind than its recipe's", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const revision = yield* recipeOf(node, { slug: "db", name: "Database", yaml: DATABASE });
        const asGame = yield* refused(
          create(node, database(node, revision, { kind: "game" })),
          422,
        );
        assert.strictEqual(asGame.detail, "Database makes an app, not a game: use kind app.");
        const asApp = yield* refused(create(node, { ...game(node), kind: "app" }), 422);
        assert.strictEqual(asApp.detail, "Paper makes a game, not an app: use kind game.");
      }),
    ),
  );

  it.effect("refuses a recipe made for another architecture", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const here = yield* NodeArchitecture;
        const other = here === "amd64" ? "arm64" : "amd64";
        const yaml = DATABASE.replace("kind: app\n", `kind: app\narchitectures: [${other}]\n`);
        const revision = yield* recipeOf(node, { slug: "db", name: "Database", yaml });
        const wrong = yield* refused(create(node, database(node, revision)), 422);
        assert.strictEqual(
          wrong.detail,
          `Database runs on ${other} only, and this node is ${here}.`,
        );
        const fits = DATABASE.replace("kind: app\n", `kind: app\narchitectures: [${here}]\n`);
        const right = yield* recipeOf(node, { slug: "db2", name: "Database", yaml: fits });
        yield* created(node, database(node, right));
      }),
    ),
  );

  it.effect("updates an app made from a recipe, which a game alone could before", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const revision = yield* recipeOf(node, { slug: "db", name: "Database", yaml: DATABASE });
        const unit = yield* created(node, database(node, revision));
        const update = yield* recipeRun(node, unit.id, "update");
        yield* done(update);
        const after = yield* unitOf(node, unit.id);
        assert.strictEqual(after.observedState, "running");
      }),
    ),
  );

  it.effect("fills an app's volumes from its image when its recipe runs again", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const revision = yield* recipeOf(node, { slug: "db", name: "Database", yaml: DATABASE });
        const unit = yield* created(node, database(node, revision));
        const install = yield* recipeRun(node, unit.id, "install");
        yield* done(install);
        const tags = yield* TestAccess.select`
          SELECT s.tag FROM operation_step s JOIN operation o ON o.id = s.operation_id
          WHERE o.kind = 'unit.install' AND o.scope = ${`unit:${unit.id}`}
        `;
        // A setup that failed before its volumes were filled fills them on the retry.
        assert.include(
          Arr.map(tags, ([tag]) => String(tag)),
          PREPARATION_STEPS.seed,
        );
      }),
    ),
  );

  it.effect("moves an app to a revision of its kind, never to one of another", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const first = yield* recipeOf(node, { slug: "db", name: "Database", yaml: DATABASE });
        const unit = yield* created(node, database(node, first));
        const recipe = unit.recipeId ?? "";
        const asGame = yield* revise(node, recipe, DATABASE.replace("kind: app", "kind: game"));
        const move = (recipeRevisionId: Ids.RecipeRevisionId) =>
          unitOf(node, unit.id).pipe(
            Effect.flatMap(({ revision }) =>
              node.send(`/v1/units/${unit.id}`, {
                method: "PATCH",
                cookie: node.cookie,
                json: { revision, recipeRevisionId },
              }),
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
    ),
  );

  it.effect("brings an unedited built-in up to the shipped YAML, its servers staying put", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "alloco-recipes-" });
        const ship = (yaml: string) =>
          Effect.andThen(fs.writeFileString(`${dir}/db.yaml`, yaml), BuiltinRecipes.seed(dir));
        const latest = node.send("/v1/recipes", { cookie: node.cookie }).pipe(
          Effect.flatMap((sent) => as(Catalog.RecipeList)(sent.json)),
          Effect.map((list) => list.recipes.find((recipe) => recipe.slug === "db")),
          Effect.flatMap(Effect.fromNullishOr),
        );
        yield* ship(DATABASE);
        const first = yield* latest;
        const unit = yield* created(node, database(node, first.latestRevision.id));

        const shipped = DATABASE.replace("SIGINT", "SIGTERM");
        yield* ship(shipped);
        const second = yield* latest;
        assert.strictEqual(second.latestRevision.number, 2);
        assert.strictEqual(second.latestRevision.yaml, shipped);
        const after = yield* unitOf(node, unit.id);
        assert.strictEqual(after.config?.pinnedRecipeRevisionId, first.latestRevision.id);
        assert.isFalse(after.config?.pendingRestart);
        assert.strictEqual(after.observedState, "running");
        yield* ship(shipped);
        assert.strictEqual((yield* latest).latestRevision.number, 2, "once per shipped YAML");

        const ours = shipped.replace("name: Database", "name: Our database");
        const edit = yield* node.send(`/v1/recipes/${second.id}`, {
          method: "PATCH",
          cookie: node.cookie,
          json: { yaml: ours, revision: second.revision },
        });
        const editBody = yield* jsonText(edit.json);
        assert.strictEqual(edit.status, 200, editBody);
        yield* ship(DATABASE.replace("SIGINT", "SIGQUIT"));
        const kept = yield* latest;
        assert.strictEqual(kept.latestRevision.yaml, ours, "an edited built-in is never touched");
      }),
    ),
  );

  it.effect("follows each shipped YAML of an unedited built-in, its name too unless renamed", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "alloco-recipes-" });
        const ship = (yaml: string) =>
          Effect.andThen(fs.writeFileString(`${dir}/db.yaml`, yaml), BuiltinRecipes.seed(dir));
        const latest = node.send("/v1/recipes", { cookie: node.cookie }).pipe(
          Effect.flatMap((sent) => as(Catalog.RecipeList)(sent.json)),
          Effect.map((list) => list.recipes.find((recipe) => recipe.slug === "db")),
          Effect.flatMap(Effect.fromNullishOr),
        );
        yield* ship(DATABASE);
        const renamed = DATABASE.replace("name: Database", "name: PostgreSQL");
        yield* ship(renamed);
        const second = yield* latest;
        assert.strictEqual(second.name, "PostgreSQL", "a shipped rename renames it");
        const third = renamed.replace("SIGINT", "SIGTERM");
        yield* ship(third);
        assert.strictEqual((yield* latest).latestRevision.yaml, third, "and each later YAML");

        const named = yield* node.send(`/v1/recipes/${second.id}`, {
          method: "PATCH",
          cookie: node.cookie,
          json: { name: "Our database", revision: (yield* latest).revision },
        });
        const namedBody = yield* jsonText(named.json);
        assert.strictEqual(named.status, 200, namedBody);
        const fourth = third.replace("name: PostgreSQL", "name: Postgres");
        yield* ship(fourth);
        const after = yield* latest;
        assert.strictEqual(after.latestRevision.yaml, fourth, "a rename alone edits no YAML");
        assert.strictEqual(after.name, "Our database", "but its name stays someone's choice");
      }),
    ),
  );

  it.effect("pauses an app recipe's server for a backup, and stops a game's", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const revision = yield* recipeOf(node, { slug: "db", name: "Database", yaml: DATABASE });
        yield* created(node, database(node, revision));
        const app = yield* quiescedBy(node, node.volume.id);
        assert.deepStrictEqual(app, ["pause container"]);

        const world = yield* volumeIn(node, node.project.id, "world2");
        yield* created(node, { ...game(node), mounts: [{ volumeId: world.id, target: "/data" }] });
        const stopped = yield* quiescedBy(node, world.id);
        assert.deepStrictEqual(stopped, ["stop container"]);
      }),
    ),
  );
});
