/**
 * A server that prints its secrets in every way at hand, before and after they are replaced and
 * while alloco is down: no answer of the API and no file alloco keeps has one of them.
 */
import type { Ids } from "@alloco/contract";
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import { Label } from "@alloco/runtime/engine/Labels.ts";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";

import * as TestNode from "#TestNode.ts";

import * as Lab from "./Lab.ts";

const API_KEY = `Kx7/qP"9\\z&Lm 42wT`;
const NEXT_KEY = "second-Vb83-value";
const SHARED = "shared-Jq51-value";
const DATABASE_URL = `postgres://app:${SHARED}@db/app`;
const PEM = [
  "-----BEGIN PRIVATE KEY-----",
  "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7VJTUt9Us8cKj",
  "MzEfYyjiWA4R4/M2bS1GB4t7NXp98C3SC6dVMvDuictGeurT8jNbvJZHtCSuYEvu",
  "-----END PRIVATE KEY-----",
].join("\n");

const LEAK = String.raw`
half=$(printf %s "$API_KEY" | cut -c1-8)
rest=$(printf %s "$API_KEY" | cut -c9-)
leak() {
  echo "raw $API_KEY and $SHARED"
  echo "error $API_KEY" >&2
  printf 'soon %s' "$half"; sleep 0.02; echo "$rest"
  printf 'late %s' "$half"; sleep 0.5; echo "$rest"
  printf 'color %s\033[K%s\n' "$half" "$rest"
  printf 'binary \377\376%s\000\n' "$API_KEY"
  printf 'json {"key":"%s"}\n' "$(printf %s "$API_KEY" | sed 's/[\\"]/\\&/g')"
  printf 'url ?key=%s\n' "$(printf %s "$API_KEY" | sed 's/&/%26/g;s/ /%20/g;s/"/%22/g;s,/,%2F,g;s/\\/%5C/g')"
  for user in a ab abc; do printf "$user:%s" "$API_KEY" | base64; done
  echo "$PEM" | sed 's/^/INFO /'
  echo "$PEM" | base64 | sed 's/^/wrapped /'
  printf 'dsn postgres://%s:%s' app "$SHARED"; sleep 0.5; echo "@db/app"
  cat /etc/app.conf
  echo "leaked $1"
}
leak start
while read -r word argument; do
  case "$word" in
    leak) leak "$argument" ;;
    later) (sleep 3; leak later) & ;;
    *) echo "heard $word $argument" ;;
  esac
done
`;

const indented = (text: string) =>
  Arr.join(
    Arr.map(text.trim().split("\n"), (line) => `      ${line}`),
    "\n",
  );

const recipe = (image: string) => `
slug: leaky
name: Leaky
runtime:
  image: ${image}
  user: { uid: 1000, gid: 1000 }
  cmd: ["sh", "/etc/leak.sh"]
  workingDir: /data
  console: true
  stopGraceSeconds: 1
volumes:
  - name: world
    target: /data
variables:
  API_KEY: { secret: true, required: true }
  PEM: { secret: true, required: true }
  DATABASE_URL: { secret: true, required: true }
managedFiles:
  - target: /etc/leak.sh
    content: |
${indented(LEAK)}
  - target: /etc/app.conf
    content: "key={{API_KEY}}\\n"
install:
  - name: Install
    shell: { script: "echo \\"installing with $API_KEY\\"; echo \\"$PEM\\" >&2; sleep 1" }
`;

/** Whatever shows `value`, spelled here without the code under test. */
const needlesOf = (value: string) => [
  ...value.split("\n").filter((line) => !line.startsWith("-----")),
  encodeURIComponent(value),
  value.replaceAll("\\", "\\\\").replaceAll('"', '\\"'),
  ...Arr.flatMap(["", "a", "ab"], (before) => {
    const line = value.split("\n").at(1) ?? value;
    const encoded = Buffer.from(`${before}${line}`).toString("base64").slice(4, -4);
    return encoded.match(/.{12}/gu) ?? [];
  }),
];
const NEEDLES = [
  "postgres://app",
  ...Arr.flatMap([API_KEY, NEXT_KEY, SHARED, DATABASE_URL, PEM], needlesOf),
];

const showsNone = (where: string, text: string) => {
  // A body escapes the output it has as JSON.
  const plain = text.replaceAll("\\\\", "\\").replaceAll('\\"', '"');
  for (const needle of NEEDLES) {
    assert.isFalse(text.includes(needle) || plain.includes(needle), `${where} shows ${needle}`);
  }
};

const Runs = Schema.Struct({ runs: Schema.Array(Schema.Struct({ id: Schema.String })) });
const Operations = Schema.Struct({
  operations: Schema.Array(Schema.Struct({ id: Schema.String })),
});
const decodeRuns = Schema.decodeUnknownEffect(Runs);
const decodeOperations = Schema.decodeUnknownEffect(Operations);

type Node = Pick<Lab.Scene, "send" | "cookie">;

const bodyOf = Effect.fn("SecretsLab.bodyOf")(function* (node: Node, path: string) {
  const sent = yield* node.send(path, { cookie: node.cookie });
  assert.strictEqual(sent.status, 200, path);
  const body = yield* Lab.encodeJson(sent.json);
  showsNone(path, body);
  return body;
});

const searchApi = Effect.fn("SecretsLab.searchApi")(function* (node: Node, unit: Ids.UnitId) {
  const { json: runs } = yield* node.send(`/v1/units/${unit}/runs`, { cookie: node.cookie });
  const { json: operations } = yield* node.send("/v1/operations", { cookie: node.cookie });
  const listedRuns = yield* decodeRuns(runs);
  const listedOperations = yield* decodeOperations(operations);
  const bodies = yield* Effect.forEach(
    [
      `/v1/units/${unit}`,
      `/v1/units/${unit}/console/output?after=0&limit=5000`,
      `/v1/units/${unit}/variables`,
      `/v1/history?scope=unit:${unit}`,
      "/v1/operations",
      ...Arr.map(listedRuns.runs, ({ id }) => `/v1/units/${unit}/runs/${id}/logs`),
      ...Arr.flatMap(listedOperations.operations, ({ id }) => [
        `/v1/operations/${id}`,
        `/v1/operations/${id}/log`,
      ]),
    ],
    (path) => bodyOf(node, path),
    { concurrency: 1 },
  );
  return Arr.join(bodies, "\n");
});

/** Every file below `dirs`, as bytes: SQLite and its journal included. */
const searchDisk = Effect.fn("SecretsLab.searchDisk")(function* (dirs: ReadonlyArray<string>) {
  const found = yield* Lab.host("find", [...dirs, "-type", "f", "-size", "+0"]);
  const fs = yield* FileSystem.FileSystem;
  const files = found.split("\n");
  yield* Effect.forEach(
    files,
    (file) =>
      Effect.map(fs.readFile(file), (bytes) =>
        showsNone(file, Buffer.from(bytes).toString("latin1")),
      ),
    { concurrency: 1 },
  );
  return files;
});

const exec = Effect.fn("SecretsLab.exec")(function* (node: Node, unit: Ids.UnitId, cmd: string) {
  const sent = yield* node.send(`/v1/units/${unit}/exec`, {
    method: "POST",
    cookie: node.cookie,
    json: { cmd: ["sh", "-c", cmd] },
  });
  assert.strictEqual(sent.status, 200);
  return yield* Lab.encodeJson(sent.json);
});

const say = (node: Node, unit: Ids.UnitId, command: string) =>
  node.send(`/v1/units/${unit}/console/commands`, {
    method: "POST",
    cookie: node.cookie,
    json: { command },
  });

const setSecret = Effect.fn("SecretsLab.setSecret")(function* (
  node: Node,
  holder: string,
  key: string,
  value: string,
  revision: number | null,
) {
  const sent = yield* node.send(`/v1/${holder}/variables`, {
    method: "POST",
    cookie: node.cookie,
    json: { edits: [{ op: "set", key, kind: "secret", value, revision }] },
  });
  assert.strictEqual(sent.status, 200);
  return yield* Lab.encodeJson(sent.json);
});

const LINES = [
  "raw",
  "error",
  "soon",
  "late",
  "color",
  "binary",
  "json",
  "url",
  "wrapped",
  "dsn",
] as const;

layer(Lab.platform, { excludeTestServices: true })("Lab: secrets in output", (it) => {
  it.effect("keeps every secret of a server out of its logs, the API and alloco's files", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const persisted = {
        root: yield* Lab.scratch("node-"),
        store: yield* Lab.scratch("store-"),
      };
      yield* fs.chmod(persisted.store, 0o700);
      const { unit, container } = yield* Lab.live(
        () =>
          Effect.gen(function* () {
            const scene = yield* Lab.setUp("/etc/eula.txt");
            const image = yield* Lab.served(scene.tools, "alloco-lab/tools");
            const revision = yield* TestNode.recipeOf(scene, {
              slug: "leaky",
              name: "Leaky",
              yaml: recipe(image),
            });
            yield* setSecret(scene, `projects/${scene.project.id}`, "SHARED", SHARED, null);
            const unit = yield* Lab.created(scene, {
              name: "leaky",
              kind: "game",
              recipeRevisionId: revision,
              mounts: [{ volumeId: scene.volume.id, target: "/data" }],
              variables: [
                { key: "API_KEY", kind: "secret", value: API_KEY },
                { key: "PEM", kind: "secret", value: PEM },
                { key: "DATABASE_URL", kind: "secret", value: DATABASE_URL },
              ],
              start: true,
            });
            yield* Lab.ask(unit.id, "leak one", "leaked one");
            const ran = yield* exec(scene, unit.id, 'echo "$API_KEY"; echo "$PEM" >&2');
            showsNone("exec", ran);
            assert.include(ran, "[alloco_secret]");

            // The process still has the first value once the variable has the next one.
            const marked = yield* setSecret(scene, `units/${unit.id}`, "PIN", "1234", null);
            assert.include(marked, '"unmasked":"short"');
            const body = yield* bodyOf(scene, `/v1/units/${unit.id}/variables`);
            const at = /"key":"API_KEY"[^}]*?"revision":(\d+)/u.exec(body)?.[1];
            yield* setSecret(scene, `units/${unit.id}`, "API_KEY", NEXT_KEY, Number(at));
            yield* Lab.ask(unit.id, "leak two", "leaked two");
            yield* say(scene, unit.id, `${NEXT_KEY} again`);
            yield* say(scene, unit.id, "say done");
            yield* Lab.ask(unit.id, "say more", "heard say more");

            const shown = yield* searchApi(scene, unit.id);
            for (const word of LINES) assert.include(shown, `${word} `);
            assert.include(shown, "heard [alloco_secret] again");
            assert.include(shown, "installing with [alloco_secret]");
            const engine = yield* Engine;
            const [server] = yield* engine.listContainers({
              [Label.unit]: unit.id,
              [Label.kind]: "server",
            });
            if (server === undefined) return yield* Effect.die("the server has no container");
            yield* say(scene, unit.id, "later");
            return { unit, container: server.id };
          }),
        { ...persisted, keep: true },
      );

      // oxlint-disable-next-line alloco/no-real-time-wait-in-tests -- the container must print while the node runtime is closed.
      yield* Effect.sleep("5 seconds");
      yield* Lab.live(
        () =>
          Effect.gen(function* () {
            yield* Lab.ask(unit.id, "leak four", "leaked four");
            const text = yield* Lab.logsOf(container);
            showsNone("the engine's log", text);
            for (const when of ["start", "one", "two", "later", "four"]) {
              assert.include(text, `leaked ${when}`);
            }
            assert.include(text, "soon [alloco_secret]\n");
            assert.include(text, "INFO [alloco_secret]");
            const files = yield* searchDisk([persisted.root, persisted.store]);
            for (const kept of [/\/engine\/logs\/[0-9a-f]{64}\/\d+\.log$/u, /\/console\/unt_/u]) {
              assert.isTrue(
                Arr.some(files, (file) => kept.test(file)),
                String(kept),
              );
            }
            assert.isTrue(Arr.some(files, (file) => file.endsWith("alloco.db")));
            yield* Lab.noLockOrderViolations;
          }),
        persisted,
      );
    }),
  );
});
