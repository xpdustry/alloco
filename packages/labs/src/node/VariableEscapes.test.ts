/**
 * `${{` is reserved in a variable's value and `$${{` writes it literally, on every path a value
 * takes over `/v1`: what is stored and what the server runs with is the literal, what is read back
 * is the escaped form, and reading then saving unchanged changes nothing.
 */
import { Catalog, type Ids, VariableValues } from "@alloco/contract";
import { envLines } from "@alloco/runtime/engine/ContainerPolicy.ts";
import { FakeEngineControl } from "@alloco/runtime/engine/FakeEngine.ts";
import { Label } from "@alloco/runtime/engine/Labels.ts";
import * as TestAccess from "@alloco/server/access/TestAccess.ts";
import { as, type Sent } from "@alloco/server/api/TestHttp.ts";
import { OperationRunner } from "@alloco/server/ops/OperationRunner.ts";
import * as TestStore from "@alloco/server/store/TestStore.ts";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Formatter from "effect/Formatter";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { booted, IMAGE, type Node, recipeOf, setUp } from "#TestNode.ts";

const DOLLAR = "$";
/** The reserved opener, and its escaped form. */
const OPENER = `${DOLLAR}{{`;
const ESCAPED = `${DOLLAR}${OPENER}`;

const app = (name: string, extra: Record<string, unknown> = {}) => ({
  name,
  kind: "app",
  limits: { cpuMillis: 500, memoryMiB: 128, pidsLimit: 256 },
  process: { image: IMAGE, user: { uid: 1000, gid: 1000 }, cmd: ["serve"] },
  ...extra,
});

/** `call` answers `status`; what it answered. */
const answered = <E, R>(call: Effect.Effect<Sent, E, R>, status: number) =>
  Effect.tap(call, (sent) =>
    Effect.sync(() => assert.strictEqual(sent.status, status, Formatter.format(sent.json))),
  );

/** Creates `json` and waits for its operation, which must end done. */
const made = Effect.fn("made")(function* (node: Node, json: unknown) {
  const sent = yield* answered(
    node.send(`/v1/projects/${node.project.id}/units`, {
      method: "POST",
      cookie: node.cookie,
      json,
    }),
    201,
  );
  const change = yield* as(Catalog.UnitChange)(sent.json);
  if (change.operationId !== null) {
    const ended = yield* (yield* OperationRunner).awaitOperation(change.operationId);
    assert.strictEqual(ended.state, "done", ended.error ?? "");
  }
  return change.unit;
});

/** The store holds `expected` as `unit`'s plain variables, by key: the literal, never escaped. */
const holds = (unit: Ids.UnitId, expected: ReadonlyArray<readonly [string, string]>) =>
  Effect.map(
    TestAccess.select`
      SELECT key, value FROM variable WHERE unit_id = ${unit} AND kind = 'value' ORDER BY key
    `,
    (rows) => assert.deepStrictEqual(rows, expected),
  );

/** A variable list as it is on the wire: its values as sent, not decoded. */
const WireList = Schema.Struct({
  variables: Schema.Array(
    Schema.Struct({
      key: Schema.String,
      value: Schema.NullOr(Schema.String),
      revision: Schema.Int,
    }),
  ),
});

const onWire = (node: Node, unit: Ids.UnitId) =>
  node.send(`/v1/units/${unit}/variables`, { cookie: node.cookie }).pipe(
    Effect.flatMap((sent) => as(WireList)(sent.json)),
    Effect.map((list) => list.variables),
  );

/** The environment the engine was last asked to run `unit`'s server with. */
const envOf = Effect.fn("envOf")(function* (unit: Ids.UnitId) {
  const created = yield* (yield* FakeEngineControl).created;
  const server = Arr.findLast(
    created,
    ({ resolved }) =>
      resolved.labels[Label.kind] === "server" && resolved.labels[Label.unit] === unit,
  );
  if (Option.isNone(server)) return yield* Effect.die(`${unit} never ran`);
  return envLines(server.value.resolved.process);
});

layer(TestStore.platform, { buildPerTest: true })("variable values", (it) => {
  it.effect("start a server with the literal its escaped form names", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const unit = yield* made(
          node,
          app("web", {
            variables: [
              { key: "MOTD", kind: "value", value: `${ESCAPED}a.B}}` },
              { key: "TOKEN", kind: "secret", value: `${ESCAPED}s.T}} and $HOME` },
            ],
            start: true,
          }),
        );
        const env = yield* envOf(unit.id);
        assert.include(env, `MOTD=${OPENER}a.B}}`);
        assert.include(env, `TOKEN=${OPENER}s.T}} and $HOME`);
        yield* holds(unit.id, [["MOTD", `${OPENER}a.B}}`]]);
      }),
    ),
  );

  it.effect("read back escaped, save unchanged, and refuse an unescaped opener", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const unit = yield* made(node, app("web"));
        const url = `/v1/units/${unit.id}/variables`;
        const set = (key: string, kind: string, value: string, revision: number | null) =>
          node.send(url, {
            method: "POST",
            cookie: node.cookie,
            json: { edits: [{ op: "set", key, kind, value, revision }] },
          });
        for (const kind of ["value", "secret"]) {
          const reserved = yield* answered(
            set("MOTD", kind, `pg://${OPENER}db.PASSWORD}}`, null),
            400,
          );
          assert.include(Formatter.format(reserved.json), VariableValues.RESERVED_REFUSAL);
        }
        const none = yield* onWire(node, unit.id);
        assert.deepStrictEqual(none, [], "nothing of a refused edit is written");

        const written = `$$${ESCAPED}x}} costs $5`;
        const literal = `$$${OPENER}x}} costs $5`;
        yield* answered(set("MOTD", "value", written, null), 200);
        yield* holds(unit.id, [["MOTD", literal]]);
        const [read] = yield* onWire(node, unit.id);
        assert.strictEqual(read?.value, written, "read back as it was written");
        // A client sends back what it read, unchanged: the store holds the same value.
        yield* answered(set("MOTD", "value", read?.value ?? "", read?.revision ?? null), 200);
        yield* holds(unit.id, [["MOTD", literal]]);

        yield* answered(set("KEY", "secret", `${ESCAPED}k}}`, null), 200);
        const revealed = yield* node
          .send(`${url}/KEY/reveal`, { method: "POST", cookie: node.cookie })
          .pipe(Effect.flatMap((sent) => as(Catalog.RevealedSecret)(sent.json)));
        assert.strictEqual(revealed.value, `${OPENER}k}}`, "a reveal shows what the server runs");
      }),
    ),
  );

  it.effect("take a recipe default escaped, and refuse a recipe whose default is not", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const yaml = (motd: string) =>
          [
            "slug: motd",
            "name: Motd",
            "runtime:",
            `  image: ${IMAGE}`,
            "  user: { uid: 1000, gid: 1000 }",
            '  cmd: ["serve"]',
            "  workingDir: /data",
            "volumes:",
            "  - name: world",
            "    target: /data",
            "install:",
            "  - name: Download",
            '    shell: { script: "echo installing" }',
            "variables:",
            "  MOTD:",
            `    default: "${motd}"`,
            "",
          ].join("\n");
        const refused = yield* answered(
          node.send("/v1/recipes", {
            method: "POST",
            cookie: node.cookie,
            json: { slug: "motd", name: "Motd", yaml: yaml(`${OPENER}a.B}}`) },
          }),
          422,
        );
        assert.include(Formatter.format(refused.json), VariableValues.RESERVED_REFUSAL);

        const revision = yield* recipeOf(node, {
          slug: "motd",
          name: "Motd",
          yaml: yaml(`${ESCAPED}a.B}}`),
        });
        const unit = yield* made(node, {
          name: "game",
          kind: "game",
          recipeRevisionId: revision,
          mounts: [{ volumeId: node.volume.id, target: "/data" }],
          start: true,
        });
        yield* holds(unit.id, [["MOTD", `${OPENER}a.B}}`]]);
        const env = yield* envOf(unit.id);
        assert.include(env, `MOTD=${OPENER}a.B}}`);
        const [read] = yield* onWire(node, unit.id);
        assert.strictEqual(read?.value, `${ESCAPED}a.B}}`, "read back as the recipe wrote it");
      }),
    ),
  );
});
