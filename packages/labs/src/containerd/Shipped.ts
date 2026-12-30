import { Catalog, type Ids, Runtime } from "@alloco/contract";
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import type { ContainerId } from "@alloco/runtime/engine/EngineTypes.ts";
import { as, jsonText, bodyAs } from "@alloco/server/api/TestHttp.ts";
import * as BuiltinRecipes from "@alloco/server/app/BuiltinRecipes.ts";
import { OperationRunner } from "@alloco/server/ops/OperationRunner.ts";
import * as Parser from "@alloco/server/recipes/format/Parser.ts";
import { assert } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Console from "effect/Console";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Result from "effect/Result";

import * as TestNode from "#TestNode.ts";

import * as Lab from "./Lab.ts";

type Scene = Pick<TestNode.Node, "send" | "cookie">;

/** `recipes/<slug>.yaml`, parsed as the node parses it. */
export const shipped = Effect.fn("Shipped.shipped")(function* (slug: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const yaml = yield* fs.readFileString(path.join(BuiltinRecipes.DEFAULT_DIR, `${slug}.yaml`));
  const parsed = Parser.parse(yaml);
  if (Result.isFailure(parsed)) {
    return yield* Effect.die(`recipes/${slug}.yaml: ${parsed.failure.message}`);
  }
  return parsed.success;
});

/** The latest revision of the recipe the node seeded as `slug`. */
const seededRevision = Effect.fn("Shipped.seededRevision")(function* (scene: Scene, slug: string) {
  const listed = yield* scene.send
    .get("/api/recipes", scene.cookie)
    .pipe(bodyAs(Catalog.RecipeList));
  const found = Arr.findFirst(listed.recipes, (recipe) => recipe.slug === slug);
  if (found._tag === "None") {
    const slugs = Arr.join(
      Arr.map(listed.recipes, (recipe) => recipe.slug),
      ", ",
    );
    return yield* Effect.die(`the seeder left no ${slug} recipe, only: ${slugs}`);
  }
  assert.isTrue(found.value.builtIn, `${slug} is marked as shipped`);
  return found.value.latestRevision.id;
});

/** The unit once `check` holds of it, within `within`. */
const until = (
  scene: Scene,
  unitId: Ids.UnitId,
  check: (unit: Catalog.Unit) => boolean,
  within: "5 minutes" | "15 minutes" = "5 minutes",
) => Lab.until(Lab.unitNow(scene, unitId), check, { within, every: "500 millis" });

const ready = (scene: Scene, unitId: Ids.UnitId, within?: "15 minutes") =>
  until(scene, unitId, (unit) => unit.runtime.ready, within);

const stopped = (scene: Scene, unitId: Ids.UnitId) =>
  until(scene, unitId, (unit) => unit.observedState === "stopped");

/** Backs `volumeId` up by hand, waiting for it to finish. */
export const backedUp = Effect.fn("Shipped.backedUp")(function* (
  scene: Scene,
  volumeId: Ids.VolumeId,
) {
  const sent = yield* scene.send.post(`/api/volumes/${volumeId}/backups`, scene.cookie);
  const body = yield* jsonText(sent.json);
  assert.strictEqual(sent.status, 202, body);
  const { operationId } = yield* TestNode.decodeAccepted(sent.json);
  return yield* TestNode.done(operationId);
});

/**
 * Creates a server as `TestNode.created` does, and prints the output of the steps that failed when
 * its setup does not finish: what an upstream such as Steam said is all a weekly run leaves.
 */
const created = Effect.fn("Shipped.created")(function* (
  scene: Pick<TestNode.Node, "send" | "cookie" | "project">,
  json: unknown,
) {
  const sent = yield* scene.send.post(
    `/api/projects/${scene.project.id}/units`,
    scene.cookie,
    json,
  );
  const body = yield* jsonText(sent.json);
  assert.strictEqual(sent.status, 201, body);
  const change = yield* as(Catalog.UnitChange)(sent.json);
  if (change.operationId !== null) {
    const ended = yield* (yield* OperationRunner).awaitOperation(change.operationId);
    if (ended.state !== "done") {
      const log = yield* scene.send
        .get(`/api/operations/${change.operationId}/log`, scene.cookie)
        .pipe(bodyAs(Runtime.OperationLog));
      for (const entry of log.entries) {
        if (entry.exitCode === 0) continue;
        yield* Console.log(`${entry.tag} exited ${entry.exitCode}:\n${entry.output.slice(-4000)}`);
      }
      assert.strictEqual(ended.state, "done", ended.error ?? "");
    }
  }
  return yield* TestNode.unitOf(scene, change.unit.id);
});

/** Runs the recipe's `phase` steps on the unit, waiting for the operation. */
const ranRecipe = Effect.fn("Shipped.ranRecipe")(function* (
  scene: Scene,
  unitId: Ids.UnitId,
  phase: "update" | "reinstall",
) {
  const operationId = yield* TestNode.recipeRun(scene, unitId, phase);
  return yield* TestNode.done(operationId);
});

const stateOf = (container: ContainerId) =>
  Effect.flatMap(Engine, (engine) =>
    Effect.map(engine.inspectContainer(container), ({ state }) => state),
  );

/**
 * The server's output since it was made, its exit code, and whether it stopped by itself, once
 * alloco stopped it.
 */
const stoppedRun = Effect.fn("Shipped.stoppedRun")(function* (scene: Scene, unitId: Ids.UnitId) {
  const container = yield* Lab.serverOf(unitId);
  yield* TestNode.powered(scene, unitId, "stop");
  yield* stopped(scene, unitId);
  const logs = yield* Lab.logsOf(container);
  const { exitCode, oomKilled } = yield* stateOf(container);
  const state = `${exitCode} ${String(oomKilled)}`;
  return { logs, state };
});

/** Distroless images such as Loki have no du, so ask the node for volume usage. */
const measured = Effect.fn("Shipped.measured")(function* (
  scene: Scene,
  unit: Catalog.Unit,
  installedMs: number,
) {
  const container = yield* Lab.serverOf(unit.id);
  const { memoryBytes } = yield* Effect.flatMap(Engine, (engine) => engine.stats(container));
  const memory = `${Math.round(memoryBytes / 1024 / 1024)} MiB`;
  const disk = yield* Effect.forEach(
    unit.config?.mounts ?? [],
    ({ volumeId, target }) =>
      scene.send.get(`/api/volumes/${volumeId}/usage`, scene.cookie).pipe(
        bodyAs(Runtime.VolumeUsageSnapshot),
        Effect.map(({ usage }) => `${usage.bytesUsed} bytes at ${target}`),
      ),
    { concurrency: 1 },
  );
  // Printed, not logged: the lab shows only warnings from its loggers.
  yield* Console.log(
    `recipe: ${unit.name} ready ${Math.round(installedMs / 1000)} s after its creation, memory ${memory}, disk ${Arr.join(disk, ", ")}`,
  );
});

/** Held or answered over TCP, answered over UDP: what reaches a port. */
const REACHED: Readonly<Record<Catalog.Protocol, ReadonlyArray<string>>> = {
  tcp: ["open", "answered"],
  udp: ["answered"],
};

/**
 * Reaches each port the server publishes from outside, on 127.0.0.1 and on [::1], as clients over
 * IPv4 and IPv6 do: a port is reached when it answers or holds the connection. `udp` gives the
 * datagram, in hex, each UDP port answers. `unproven` names, with the reason, a TCP port whose
 * server closes a client that does not speak its protocol: one closed from outside as it is from
 * beside the server is reported "not proven", since a cut connection closes the same way. Fails
 * naming every port and address not reached.
 */
export const reachedFromOutside = Effect.fn("Shipped.reachedFromOutside")(function* (
  scene: Scene,
  unitId: Ids.UnitId,
  {
    udp = {},
    unproven = {},
  }: {
    readonly udp?: Readonly<Record<number, string>>;
    readonly unproven?: Readonly<Record<number, string>>;
  } = {},
) {
  const sent = yield* scene.send.get(`/api/units/${unitId}/ports`, scene.cookie);
  const { ports } = yield* as(Catalog.PortList)(sent.json);
  const published = Arr.filter(ports, (port) => port.hostPort !== null);
  assert.isNotEmpty(published, "the server publishes a port");
  const container = yield* Lab.serverOf(unitId);
  const seen = yield* Effect.forEach(
    published,
    Effect.fnUntraced(function* (port) {
      const name = `${port.containerPort}/${port.protocol}`;
      const payload = port.protocol === "udp" ? udp[port.containerPort] : "";
      if (payload === undefined) return yield* Effect.die(`no datagram to reach ${name} with`);
      const why = port.protocol === "tcp" ? unproven[port.containerPort] : undefined;
      const beside =
        why === undefined
          ? undefined
          : yield* Lab.reach("127.0.0.1", port.containerPort, "tcp", "", container);
      return yield* Effect.forEach(
        ["127.0.0.1", "::1"],
        (host) =>
          Effect.map(Lab.reach(host, port.hostPort ?? 0, port.protocol, payload), (outside) =>
            REACHED[port.protocol].includes(outside)
              ? { line: `${name} at ${host}: ${outside}`, reached: true }
              : outside === "closed" && beside === "closed"
                ? { line: `${name} at ${host}: not proven (${why})`, reached: true }
                : { line: `${name} at ${host}: ${outside}`, reached: false },
          ),
        { concurrency: "unbounded" },
      );
    }),
    { concurrency: "unbounded" },
  ).pipe(Effect.map(Arr.flatten));
  const lines = Arr.map(seen, (each) => each.line);
  yield* Console.log(`reached: ${Arr.join(lines, "; ")}`);
  assert.isTrue(
    Arr.every(seen, (each) => each.reached),
    `not every published port is reached from outside:\n${Arr.join(lines, "\n")}`,
  );
});

/**
 * `Lab.live` on a node with public IPv6, as most on the internet are: project networks get IPv6
 * and published ports are published on IPv6 too, so a server that listens on IPv4 only shows.
 */
export const live = <A, E, R>(test: () => Effect.Effect<A, E, R>) =>
  Lab.live(test, undefined, { publicIpv6: true });

const GiB = 1024 * 1024 * 1024;

interface Made {
  readonly unit: Catalog.Unit;
  readonly scene: Effect.Success<ReturnType<typeof TestNode.signedIn>>;
  readonly volumeId: Ids.VolumeId;
}

/**
 * A server made from the seeded `slug` as the panel makes one: the recipe's kind and volumes,
 * `values` for its form, `ports` when it publishes any. Logs its install time, memory and disk.
 */
export const madeFrom = Effect.fn("Shipped.madeFrom")(function* (
  slug: string,
  options: {
    readonly values?: Readonly<Record<string, string>>;
    readonly ports?: ReadonlyArray<Catalog.PortCreate>;
    readonly capGiB?: number;
    readonly within?: "15 minutes";
  } = {},
) {
  const recipe = yield* shipped(slug);
  yield* BuiltinRecipes.seed(BuiltinRecipes.DEFAULT_DIR);
  const scene = yield* TestNode.signedIn(`catalogue-${slug}`);
  const revision = yield* seededRevision(scene, slug);
  yield* Lab.imageId(recipe.runtime.image);
  if (options.ports !== undefined) {
    const sent = yield* scene.send.post(`/api/orgs/${scene.org}/port-ranges`, scene.cookie, {
      fromPort: 31_000,
      toPort: 31_099,
    });
    assert.strictEqual(sent.status, 201);
  }
  const startedAt = yield* Clock.currentTimeMillis;
  const unit = yield* created(scene, {
    name: slug,
    kind: recipe.kind,
    recipeRevisionId: revision,
    values: options.values ?? {},
    ...(options.ports === undefined ? {} : { ports: options.ports }),
    mounts: Arr.map(recipe.volumes, (volume) => ({
      create: { name: `${slug}-${volume.name}`, capBytes: (options.capGiB ?? 4) * GiB },
      target: volume.target,
    })),
    start: true,
  });
  yield* ready(scene, unit.id, options.within);
  yield* measured(scene, unit, (yield* Clock.currentTimeMillis) - startedAt);
  const [mount] = unit.config?.mounts ?? [];
  if (mount === undefined) return yield* Effect.die(`${slug} mounts no volume`);
  const made: Made = { unit, scene, volumeId: mount.volumeId };
  return made;
});

/** Starts the server again, ready, and its new container. */
const startedAgain = Effect.fn("Shipped.startedAgain")(function* (made: Made) {
  yield* TestNode.powered(made.scene, made.unit.id, "start");
  yield* ready(made.scene, made.unit.id);
  return yield* Lab.serverOf(made.unit.id);
});

/** Runs the recipe's update, and the server is ready again: on a newer image digest or download. */
const updated = Effect.fn("Shipped.updated")(function* (made: Made) {
  yield* ranRecipe(made.scene, made.unit.id, "update");
  yield* ready(made.scene, made.unit.id);
  return yield* Lab.serverOf(made.unit.id);
});

/** A server made from the shipped `slug`: a file on its volume outlives a stop, a start and an update. */
export const keepsItsVolume = (slug: string, options: Parameters<typeof madeFrom>[1] = {}) =>
  live(() =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const made = yield* madeFrom(slug, options);
      const kept = `${yield* TestNode.directoryOf(made.volumeId)}/alloco-lab-kept`;
      yield* fs.writeFileString(kept, slug);
      const keeps = (after: string) =>
        Effect.map(fs.readFileString(kept), (text) => assert.strictEqual(text, slug, after));
      const [stopping] = yield* Effect.timed(stoppedRun(made.scene, made.unit.id));
      yield* keeps("after a stop");
      const [starting] = yield* Effect.timed(startedAgain(made));
      const [updating] = yield* Effect.timed(updated(made));
      yield* keeps("after an update");
      yield* Console.log(
        `recipe: ${slug} stopped in ${Duration.format(stopping)}, started in ${Duration.format(starting)}, updated in ${Duration.format(updating)}`,
      );
      yield* Lab.noLockOrderViolations;
    }),
  );
