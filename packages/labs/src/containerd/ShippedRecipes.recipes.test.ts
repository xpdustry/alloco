import { Backups, Catalog, type Ids } from "@alloco/contract";
import type { Recipe } from "@alloco/contract/recipe-format";
import { ConsoleBroker } from "@alloco/runtime/console/ConsoleBroker.ts";
import { as } from "@alloco/server/api/TestHttp.ts";
import * as BuiltinRecipes from "@alloco/server/app/BuiltinRecipes.ts";
import * as RecipeRunner from "@alloco/server/recipes/RecipeRunner.ts";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";

import * as TestNode from "#TestNode.ts";

import * as Lab from "./Lab.ts";
import * as Shipped from "./Shipped.ts";

const GiB = 1024 * 1024 * 1024;

class NotYet extends Schema.TaggedError<NotYet>()("NotYet", { detail: Schema.String }) {}

interface RecipeSpec {
  readonly slug: string;
  /** Required variables only so recipe defaults (e.g. `MC_VERSION`) are tested as shipped. */
  readonly values: Readonly<Record<string, string>>;
  readonly command: string;
  readonly answer: string;
  /** Published, and reached from outside over IPv4 and IPv6. */
  readonly ports: ReadonlyArray<Catalog.PortCreate>;
  /** The datagram, in hex, each published UDP port answers. */
  readonly udp?: Readonly<Record<number, string>>;
  /** A change the server keeps in memory until it saves: how to make it, undo it and see it. */
  readonly change?: Readonly<Record<"make" | "undo" | "show" | "seen", string>>;
  /** What a client says as it connects, and later on the same connection, each answered. */
  readonly client?: Readonly<Record<"hello" | "later", ReadonlyArray<number>>>;
}

const RECIPES: ReadonlyArray<RecipeSpec> = [
  {
    slug: "paper",
    values: { ACCEPT_EULA: "true" },
    command: "list",
    answer: "players online",
    ports: [{ containerPort: 25_565, protocol: "tcp", hostPort: 31_065 }],
    change: {
      make: "scoreboard objectives add kept dummy",
      undo: "scoreboard objectives remove kept",
      show: "scoreboard objectives list",
      seen: "[kept]",
    },
    // A server list ping: the handshake with the status request, then the ping, answered as sent.
    client: {
      hello: [7, 0, 0, 1, 0x61, 0x63, 0xdd, 1, 1, 0],
      later: [9, 1, 0, 0, 0, 0, 0, 0, 0, 7],
    },
  },
  {
    slug: "mindustry",
    values: {},
    command: "version",
    answer: "Version: Mindustry",
    ports: [
      { containerPort: 6567, protocol: "tcp", hostPort: 31_067 },
      { containerPort: 6567, protocol: "udp", hostPort: 31_067 },
    ],
    // A server-list ping: Mindustry answers it with its name and map.
    udp: { 6567: "fe01" },
  },
  {
    slug: "terraria",
    values: { WORLD_SIZE: "1" },
    command: "save",
    answer: "Backing up world file",
    ports: [{ containerPort: 7777, protocol: "tcp", hostPort: 31_078 }],
  },
];

const consoleMark = Effect.fn("Recipes.consoleMark")(function* (unitId: Ids.UnitId) {
  const broker = yield* ConsoleBroker;
  const page = yield* broker.readAfter(unitId, undefined, 1);
  return page.lastSeq;
});

const ready = Effect.fn("Recipes.ready")(function* (
  unitId: Ids.UnitId,
  recipe: Recipe,
  afterSeq: number,
) {
  const broker = yield* ConsoleBroker;
  const line = yield* RecipeRunner.awaitReadiness(broker, unitId, recipe.readiness, { afterSeq });
  assert.isTrue(line._tag === "Some", `${recipe.slug} declares a readiness line`);
});

const observed = (
  scene: Pick<TestNode.Node, "send" | "cookie">,
  unitId: Ids.UnitId,
  state: Catalog.Unit["observedState"],
) =>
  Lab.eventually(
    Lab.unitNow(scene, unitId).pipe(
      Effect.filterOrElse(
        (unit) => unit.observedState === state,
        (unit) => NotYet.make({ detail: `${String(unit.observedState)}, not ${String(state)}` }),
      ),
    ),
    { within: "2 minutes", every: "500 millis" },
  );

/** Verifies `doneLine` answered `lifecycle.save`'s command, and tells whether a stop command came after. */
const saved = Effect.fn("Recipes.saved")(function* (
  unitId: Ids.UnitId,
  recipe: Recipe,
  afterSeq: number,
) {
  const { save } = recipe.lifecycle;
  if (save === undefined) return yield* Effect.die(`${recipe.slug} declares no save`);
  const broker = yield* ConsoleBroker;
  const page = yield* broker.readAfter(unitId, afterSeq, 5000);
  assert.isFalse(page.truncated, "the console kept every line since the mark");
  const lines = page.lines;
  const sent = (command: string, from: number) =>
    Arr.findFirstIndex(
      lines,
      (line, index) => index > from && line.stream === "stdin" && Str.trim(line.text) === command,
    );
  const saveAt = sent(save.command, -1);
  if (saveAt._tag === "None") return yield* Effect.die(`"${save.command}" was never sent`);
  const doneAt = Arr.findFirstIndex(
    lines,
    (line, index) =>
      index > saveAt.value && line.stream !== "stdin" && Str.includes(save.doneLine)(line.text),
  );
  if (doneAt._tag === "None") return yield* Effect.die(`"${save.doneLine}" never answered`);
  const [first] = recipe.lifecycle.stop;
  return { stopSent: first !== undefined && sent(first, doneAt.value)._tag === "Some" };
});

const savedThenStopped = Effect.fn("Recipes.savedThenStopped")(function* (
  unitId: Ids.UnitId,
  recipe: Recipe,
  afterSeq: number,
) {
  const { stopSent } = yield* saved(unitId, recipe, afterSeq);
  assert.isTrue(stopSent, `${recipe.slug}: stopped once the save was confirmed`);
});

/** Backs the volume up while a client stays connected, and the server goes on in the same run. */
const backedUpWhileConnected = Effect.fn("Recipes.backedUpWhileConnected")(function* (
  scene: Pick<TestNode.Node, "send" | "cookie">,
  unitId: Ids.UnitId,
  volumeId: Ids.VolumeId,
  recipe: Recipe,
  spec: RecipeSpec,
) {
  const client = yield* Lab.connected(spec.ports[0]?.hostPort ?? 0);
  if (spec.client !== undefined) yield* client.exchange(spec.client.hello);
  const { change } = spec;
  if (change !== undefined) {
    yield* Lab.ask(unitId, change.make, "kept");
    yield* Lab.ask(unitId, change.show, change.seen);
  }
  const runs = yield* Lab.runsOf(scene, unitId);
  const mark = yield* consoleMark(unitId);
  yield* Shipped.backedUp(scene, volumeId);
  const { stopSent } = yield* saved(unitId, recipe, mark);
  assert.isFalse(stopSent, `${recipe.slug}: a backup stops nothing`);
  const after = yield* Lab.runsOf(scene, unitId);
  assert.deepStrictEqual(
    Arr.map(after, (run) => run.id),
    Arr.map(runs, (run) => run.id),
  );
  const closed = yield* client.closed;
  assert.isFalse(closed, "the client stayed connected");
  if (spec.client !== undefined) {
    const answer = yield* client.exchange(spec.client.later);
    assert.deepStrictEqual(answer, spec.client.later);
  }
  if (change !== undefined) yield* Lab.ask(unitId, change.undo, "kept");
}, Effect.scoped);

const backupOf = Effect.fn("Recipes.backupOf")(function* (
  scene: Pick<TestNode.Node, "send" | "cookie" | "project">,
  volumeId: Ids.VolumeId,
) {
  const listed = yield* scene
    .send(`/v1/projects/${scene.project.id}/backups`, { cookie: scene.cookie })
    .pipe(Effect.flatMap((sent) => as(Backups.BackupList)(sent.json)));
  const mine = Arr.filter(
    listed.backups,
    (backup) => backup.volume.id === volumeId && backup.kind === "manual",
  );
  assert.lengthOf(mine, 1, "one manual backup of the volume");
  const [backup] = mine;
  if (backup === undefined) return yield* Effect.die("no manual backup");
  assert.strictEqual(backup.state, "done");
  assert.isAbove(backup.sizeBytes ?? 0, 0);
  return backup.id;
});

const runRecipe = (spec: RecipeSpec) =>
  Shipped.live(() =>
    Effect.gen(function* () {
      const recipe = yield* Shipped.shipped(spec.slug);
      yield* BuiltinRecipes.seed(BuiltinRecipes.DEFAULT_DIR);
      const scene = yield* TestNode.signedIn(`recipe-${spec.slug}`);
      const revision = yield* Shipped.seededRevision(scene, spec.slug);
      yield* Lab.imageId(recipe.runtime.image);

      const range = yield* scene.send(`/v1/orgs/${scene.org}/port-ranges`, {
        method: "POST",
        cookie: scene.cookie,
        json: { fromPort: 31_000, toPort: 31_099 },
      });
      assert.strictEqual(range.status, 201);
      const created = yield* TestNode.created(scene, {
        name: spec.slug,
        kind: "game",
        recipeRevisionId: revision,
        values: spec.values,
        ports: spec.ports,
        mounts: Arr.map(recipe.volumes, (volume) => ({
          create: { name: `${spec.slug}-${volume.name}`, capBytes: 4 * GiB },
          target: volume.target,
        })),
        start: true,
      });
      const unitId = created.id;
      const [mount] = created.config?.mounts ?? [];
      if (mount === undefined) return yield* Effect.die("the server mounts no volume");
      const broker = yield* ConsoleBroker;
      const attached = yield* broker.awaitAttached(unitId, 60_000);
      assert.isTrue(attached, "the console attached");
      yield* ready(unitId, recipe, 0);
      yield* Shipped.ready(scene, unitId);
      yield* Effect.logInfo(`recipe: ${spec.slug} ready`);

      const said = yield* Lab.ask(unitId, spec.command, spec.answer);
      assert.include(said, spec.answer);
      yield* Shipped.reachedFromOutside(scene, unitId, { udp: spec.udp ?? {} });

      yield* backedUpWhileConnected(scene, unitId, mount.volumeId, recipe, spec);
      yield* observed(scene, unitId, "running");
      const backupId = yield* backupOf(scene, mount.volumeId);
      yield* Effect.logInfo(`recipe: ${spec.slug} backed up`);

      const beforeRestore = yield* consoleMark(unitId);
      const restoring = yield* TestNode.restoreOf(scene, backupId);
      yield* TestNode.done(restoring);
      yield* savedThenStopped(unitId, recipe, beforeRestore);
      yield* ready(unitId, recipe, beforeRestore);
      yield* observed(scene, unitId, "running");
      const again = yield* Lab.ask(unitId, spec.command, spec.answer);
      assert.include(again, spec.answer);
      if (spec.change !== undefined) yield* Lab.ask(unitId, spec.change.show, spec.change.seen);
      yield* Effect.logInfo(`recipe: ${spec.slug} restored`);

      const beforeStop = yield* consoleMark(unitId);
      yield* TestNode.powered(scene, unitId, "stop");
      yield* observed(scene, unitId, "stopped");
      yield* savedThenStopped(unitId, recipe, beforeStop);
      yield* Lab.noLockOrderViolations;
    }),
  );

layer(Lab.platform, { excludeTestServices: true, concurrent: true })("Shipped recipes", (it) => {
  it.effect.each(RECIPES)(
    "$slug installs, starts, answers, backs up, restores and stops",
    runRecipe,
  );
});
