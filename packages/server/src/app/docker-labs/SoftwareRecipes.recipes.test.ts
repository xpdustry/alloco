/**
 * Recipes for software, run against live upstreams (`pnpm test:recipes`): PostgreSQL as an app the
 * image runs on its own command, Velocity as a game with a generated secret, and Valkey as an app
 * with no console, ready from its own output. None ships as a built-in; they prove the recipe
 * format can say what real software needs.
 */
import { Catalog, type Ids } from "@alloco/contract";
import { assert, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";

import { as, jsonText } from "#api/TestHttp.ts";
import { ConsoleBroker } from "#console/ConsoleBroker.ts";
import * as TestStore from "#store/TestStore.ts";

import * as TestNode from "../TestNode.ts";
import * as Lab from "./Lab.ts";

const GiB = 1024 * 1024 * 1024;

const POSTGRESQL = `
slug: postgresql
name: PostgreSQL
kind: app
runtime:
  image: postgres:18
  user: { uid: 999, gid: 999 }
  stopSignal: SIGINT
  stopGraceSeconds: 60
limits: { cpuMillis: 1000, memoryMiB: 512 }
ports:
  - { name: sql, containerPort: 5432 }
volumes:
  - { name: data, target: /var/lib/postgresql, sizeGiB: 1 }
tmpfs:
  - { path: /var/run/postgresql, sizeMiB: 16 }
variables:
  POSTGRES_PASSWORD: { secret: true, generate: { length: 32 } }
readiness: { type: tcp, port: 5432, timeoutSeconds: 300 }
`;

const VELOCITY = `
slug: velocity
name: Velocity
runtime:
  image: eclipse-temurin:25-jre
  user: { uid: 1000, gid: 1000 }
  cmd: [java, -XX:MaxRAMPercentage=75.0, -jar, velocity.jar]
  workingDir: /server
  console: true
limits: { cpuMillis: 1000, memoryMiB: 1024 }
ports:
  - { name: proxy, containerPort: 25565 }
volumes:
  - { name: server, target: /server, sizeGiB: 1 }
variables:
  FORWARDING_SECRET: { secret: true, generate: { length: 48 } }
managedFiles:
  - { target: /server/forwarding.secret, content: "{{FORWARDING_SECRET}}", templated: true }
readiness: { type: console, doneLine: "Done (", timeoutSeconds: 300 }
lifecycle:
  stop: [end]
install:
  - name: Download Velocity
    shell:
      script: |
        ua="alloco/0.1 (+https://github.com/xpdustry/alloco)"
        api=https://fill.papermc.io/v3/projects/velocity
        version=$(curl -fsSL -A "$ua" "$api" | jq -er '[.versions[]] | flatten | map(select(test("SNAPSHOT") | not)) | first')
        build=$(curl -fsSL -A "$ua" "$api/versions/$version/builds" |
          jq -er '[.[] | select(.channel == "STABLE")] | max_by(.id) // error("no stable build")')
        url=$(printf '%s' "$build" | jq -er '.downloads."server:default".url')
        sha=$(printf '%s' "$build" | jq -er '.downloads."server:default".checksums.sha256')
        curl -fsSL -A "$ua" -o velocity.jar.download "$url"
        printf '%s  velocity.jar.download\\n' "$sha" | sha256sum -c -
        mv -f velocity.jar.download velocity.jar
`;

/** No console to type in: its output alone says it is ready. Its name is lowercase, as Valkey's. */
const VALKEY = `
slug: valkey
name: Valkey
kind: app
runtime:
  image: valkey/valkey:9
  user: { uid: 999, gid: 999 }
  cmd: [valkey-server, /data/valkey.conf]
limits: { cpuMillis: 500, memoryMiB: 256 }
ports:
  - { name: kv, containerPort: 6379 }
volumes:
  - { name: data, target: /data, sizeGiB: 1 }
tmpfs:
  - { path: /tmp, sizeMiB: 16 }
variables:
  valkey_password: { secret: true, generate: { length: 32 } }
managedFiles:
  - target: /data/valkey.conf
    templated: true
    content: |
      port 6379
      dir /data
      requirepass {{valkey_password}}
readiness: { type: console, doneLine: "Ready to accept connections tcp", timeoutSeconds: 120 }
`;

class NotYet extends Schema.TaggedError<NotYet>()("NotYet", { detail: Schema.String }) {}

/** The unit once `check` holds of it, within five minutes. */
const until = (
  scene: Pick<TestNode.Node, "send" | "cookie">,
  unitId: Ids.UnitId,
  check: (unit: Catalog.Unit) => boolean,
  what: string,
) =>
  Lab.eventually(
    Lab.unitNow(scene, unitId).pipe(
      Effect.filterOrElse(check, (unit) =>
        NotYet.make({
          detail: `${what}: ${String(unit.observedState)}, ready ${unit.runtime.ready}`,
        }),
      ),
    ),
    { within: "5 minutes", every: "2 seconds" },
  );

const revealed = Effect.fn("SoftwareRecipes.revealed")(function* (
  scene: Pick<TestNode.Node, "send" | "cookie">,
  unitId: Ids.UnitId,
  key: string,
) {
  const sent = yield* scene.send(`/v1/units/${unitId}/variables/${key}/reveal`, {
    method: "POST",
    cookie: scene.cookie,
  });
  const body = yield* jsonText(sent.json);
  assert.strictEqual(sent.status, 200, body);
  return (yield* as(Catalog.RevealedSecret)(sent.json)).value;
});

const backedUp = Effect.fn("SoftwareRecipes.backedUp")(function* (
  scene: Pick<TestNode.Node, "send" | "cookie">,
  volumeId: Ids.VolumeId,
) {
  const sent = yield* scene.send(`/v1/volumes/${volumeId}/backups`, {
    method: "POST",
    cookie: scene.cookie,
  });
  const body = yield* jsonText(sent.json);
  assert.strictEqual(sent.status, 202, body);
  const { operationId } = yield* TestNode.decodeAccepted(sent.json);
  return yield* TestNode.done(operationId);
});

/** `query` over TCP to the server's own address: the image trusts only its loopback. */
const sql = (container: string, address: string, password: string, query: string) =>
  Lab.docker([
    "exec",
    "-e",
    `PGPASSWORD=${password}`,
    container,
    "psql",
    "-h",
    address,
    "-U",
    "postgres",
    "-tAc",
    query,
  ]);

const postgresql = () =>
  Lab.live(() =>
    Effect.gen(function* () {
      const scene = yield* TestNode.signedIn("software-postgresql");
      yield* Lab.imageId("postgres:18");
      const revision = yield* TestNode.recipeOf(scene, {
        slug: "postgresql",
        name: "PostgreSQL",
        yaml: POSTGRESQL,
      });
      const made = yield* TestNode.created(scene, {
        name: "db",
        kind: "app",
        recipeRevisionId: revision,
        mounts: [{ create: { name: "db-data", capBytes: GiB }, target: "/var/lib/postgresql" }],
        start: true,
      });
      yield* until(scene, made.id, (unit) => unit.runtime.ready, "tcp readiness");
      const container = yield* Lab.serverOf(made.id);
      const stopSignal = yield* Lab.docker([
        "inspect",
        "--format",
        "{{.Config.StopSignal}}",
        container,
      ]);
      assert.strictEqual(stopSignal, "SIGINT");
      const command = yield* Lab.docker(["inspect", "--format", "{{json .Config.Cmd}}", container]);
      assert.strictEqual(command, '["postgres"]', "the image's own command");

      // The made-up password opens the database over TCP, the way other servers would reach it.
      const password = yield* revealed(scene, made.id, "POSTGRES_PASSWORD");
      assert.match(password, /^[A-Za-z0-9]{32}$/u);
      yield* sql(
        container,
        made.bridgeIp,
        password,
        "CREATE TABLE kept (word text); INSERT INTO kept VALUES ('hello')",
      );
      const refused = yield* Lab.dockerRun([
        "exec",
        "-e",
        "PGPASSWORD=wrong",
        container,
        "psql",
        "-h",
        made.bridgeIp,
        "-U",
        "postgres",
        "-tAc",
        "SELECT 1",
      ]);
      assert.notStrictEqual(refused.code, 0, "a wrong password is refused");

      // A backup pauses an app: the same run keeps going, and nothing was lost.
      const startedAt = yield* Lab.docker([
        "inspect",
        "--format",
        "{{.State.StartedAt}}",
        container,
      ]);
      const mount = made.config?.mounts[0];
      if (mount === undefined) return yield* Effect.die("the server mounts no volume");
      yield* backedUp(scene, mount.volumeId);
      const stillStartedAt = yield* Lab.docker([
        "inspect",
        "--format",
        "{{.State.StartedAt}}",
        container,
      ]);
      assert.strictEqual(stillStartedAt, startedAt, "paused, not restarted");
      const kept = yield* sql(container, made.bridgeIp, password, "SELECT word FROM kept");
      assert.strictEqual(kept, "hello");
      yield* Effect.logInfo("software: postgresql backed up");

      yield* TestNode.powered(scene, made.id, "stop");
      yield* until(scene, made.id, (unit) => unit.observedState === "stopped", "stopped");
      const logs = yield* Lab.docker(["logs", container]);
      assert.include(logs, "received fast shutdown request", "stopped by SIGINT");
      assert.include(logs, "database system is shut down");
      const exitCode = yield* Lab.docker(["inspect", "--format", "{{.State.ExitCode}}", container]);
      assert.strictEqual(exitCode, "0");
      yield* Lab.noLockOrderViolations;
    }),
  );

const velocity = () =>
  Lab.live(() =>
    Effect.gen(function* () {
      const scene = yield* TestNode.signedIn("software-velocity");
      yield* Lab.imageId("eclipse-temurin:25-jre");
      const revision = yield* TestNode.recipeOf(scene, {
        slug: "velocity",
        name: "Velocity",
        yaml: VELOCITY,
      });
      const made = yield* TestNode.created(scene, {
        name: "proxy",
        kind: "game",
        recipeRevisionId: revision,
        mounts: [{ create: { name: "proxy-server", capBytes: GiB }, target: "/server" }],
        start: true,
      });
      yield* until(scene, made.id, (unit) => unit.runtime.ready, "console readiness");
      const container = yield* Lab.serverOf(made.id);
      const secret = yield* revealed(scene, made.id, "FORWARDING_SECRET");
      assert.match(secret, /^[A-Za-z0-9]{48}$/u);
      const file = yield* Lab.docker(["exec", container, "cat", "/server/forwarding.secret"]);
      assert.strictEqual(file, secret, "the generated secret reached its file");
      const said = yield* Lab.ask(made.id, "glist", "players are currently connected");
      assert.include(said, "0 players");
      yield* Effect.logInfo("software: velocity ready");

      const broker = yield* ConsoleBroker;
      const mark = (yield* broker.readAfter(made.id, undefined, 1)).lastSeq;
      yield* TestNode.powered(scene, made.id, "stop");
      yield* until(scene, made.id, (unit) => unit.observedState === "stopped", "stopped");
      const page = yield* broker.readAfter(made.id, mark, 5000);
      assert.isTrue(
        page.lines.some((line) => line.stream === "stdin" && Str.trim(line.text) === "end"),
        "the console was asked to end",
      );
      yield* Lab.noLockOrderViolations;
    }),
  );

const valkey = () =>
  Lab.live(() =>
    Effect.gen(function* () {
      const scene = yield* TestNode.signedIn("software-valkey");
      yield* Lab.imageId("valkey/valkey:9");
      const revision = yield* TestNode.recipeOf(scene, {
        slug: "valkey",
        name: "Valkey",
        yaml: VALKEY,
      });
      const made = yield* TestNode.created(scene, {
        name: "kv",
        kind: "app",
        recipeRevisionId: revision,
        mounts: [{ create: { name: "kv-data", capBytes: GiB }, target: "/data" }],
        start: true,
      });
      yield* until(scene, made.id, (unit) => unit.runtime.ready, "console readiness");
      const container = yield* Lab.serverOf(made.id);
      const stdin = yield* Lab.docker(["inspect", "--format", "{{.Config.OpenStdin}}", container]);
      assert.strictEqual(stdin, "false", "no console to type in");
      const logs = yield* Lab.docker(["logs", container]);
      assert.include(logs, "Ready to accept connections tcp", "ready from its own output");

      const password = yield* revealed(scene, made.id, "valkey_password");
      assert.match(password, /^[A-Za-z0-9]{32}$/u);
      const pong = yield* Lab.docker([
        "exec",
        container,
        "valkey-cli",
        "--no-auth-warning",
        "-a",
        password,
        "PING",
      ]);
      assert.strictEqual(pong, "PONG", "the made-up password reached its templated file");
      const refused = yield* Lab.dockerRun([
        "exec",
        container,
        "valkey-cli",
        "--no-auth-warning",
        "-a",
        "wrong",
        "PING",
      ]);
      assert.notInclude(refused.output, "PONG", "a wrong password is refused");
      yield* Effect.logInfo("software: valkey ready");
      yield* TestNode.powered(scene, made.id, "stop");
      yield* until(scene, made.id, (unit) => unit.observedState === "stopped", "stopped");
      yield* Lab.noLockOrderViolations;
    }),
  );

layer(TestStore.platform, { excludeTestServices: true })("Software recipes", (it) => {
  it.effect(
    "PostgreSQL runs as an app, answers on its made-up password, pauses and stops",
    postgresql,
  );
  it.effect("Velocity installs, starts on its generated secret and ends", velocity);
  it.effect("Valkey runs without a console, ready from its own output line", valkey);
});
