import { Backups, type Catalog } from "@alloco/contract";
import { as } from "@alloco/server/api/TestHttp.ts";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";

import * as Lab from "./Lab.ts";
import * as Shipped from "./Shipped.ts";

const PORT = 31_021;
const PALWORLD_PORTS: ReadonlyArray<Catalog.PortCreate> = [
  { containerPort: 8211, protocol: "udp", hostPort: PORT },
];

const SAVED = "/data/server/Pal/Saved";
const SETTINGS = `${SAVED}/Config/LinuxServer/PalWorldSettings.ini`;
const ADMIN = "lab-admin-7c1e";
/** Characters a shell or awk would take for its own: they reach the file as typed. */
const JOIN_PASSWORD = "pal & join's (1),$HOME";

/**
 * The bytes waiting on the game's own socket, 8211/udp, from beside it: what reached the game and
 * it has not read yet.
 */
const QUEUED = String.raw`
for line in open("/proc/net/udp").read().splitlines()[1:]:
    fields = line.split()
    if fields[1].endswith(":2013"):
        print(int(fields[4].split(":")[1], 16))
        break
else:
    print("not listening")
`;

/** GET `path` of the REST API on 127.0.0.1:8212, as the admin, once it answers. */
const REST = String.raw`
import base64, sys, time, urllib.request
request = urllib.request.Request("http://127.0.0.1:8212" + sys.argv[1])
request.add_header("Authorization", "Basic " + base64.b64encode(b"admin:" + sys.argv[2].encode()).decode())
deadline = time.time() + 60
while True:
    try:
        with urllib.request.urlopen(request, timeout=10) as response:
            print(response.read().decode())
        break
    except OSError:
        if time.time() > deadline:
            raise
        time.sleep(1)
`;

const Info = Schema.Struct({ servername: Schema.String, worldguid: Schema.String });
const Settings = Schema.Struct({ ServerPlayerMaxNum: Schema.Finite });
const decodeInfo = Schema.decodeEffect(Schema.fromJsonString(Info));
const decodeSettings = Schema.decodeEffect(Schema.fromJsonString(Settings));

const rest = (container: string, path: string) =>
  Effect.map(Lab.besideServer(container, REST, [path, ADMIN]), Str.trim);

/** The world the server runs and its player limit, through its REST API. */
const worldOf = Effect.fn("Palworld.worldOf")(function* (container: string) {
  const info = yield* Effect.flatMap(rest(container, "/v1/api/info"), decodeInfo);
  const settings = yield* Effect.flatMap(rest(container, "/v1/api/settings"), decodeSettings);
  return { ...info, players: settings.ServerPlayerMaxNum };
});

/** Bytes queued on 8211/udp. */
const queued = Effect.fn("Palworld.queued")(function* (container: string) {
  const said = yield* Effect.map(Lab.besideServer(container, QUEUED), Str.trim);
  assert.match(said, /^\d+$/u, "the game listens on 8211/udp");
  return Number(said);
});

/** Sends `signal` to the game, the only child of the container's init. */
const signalled = (container: string, signal: "STOP" | "CONT") =>
  Lab.exec(container, ["sh", "-c", `kill -${signal} $(cat /proc/1/task/1/children)`]);

/**
 * Datagrams from outside, on 127.0.0.1 and [::1], land on the game's own socket. The game answers
 * only its own handshake, so it is stopped while they are sent: what it has not read stays queued.
 * Only the game stops, not its container: alloco unpauses a container it did not pause itself.
 */
const reachedFromOutside = Effect.fn("Palworld.reachedFromOutside")(function* (container: string) {
  yield* signalled(container, "STOP");
  const seen = yield* Effect.forEach(
    ["127.0.0.1", "::1"],
    Effect.fnUntraced(function* (host) {
      const before = yield* queued(container);
      const answer = yield* Effect.map(Lab.reach(host, PORT, "udp", "00"), Str.trim);
      const after = yield* queued(container);
      return { host, answer, before, after };
    }),
    { concurrency: 1 },
  ).pipe(Effect.ensuring(Effect.orDie(signalled(container, "CONT"))));
  const lines = Arr.map(
    seen,
    (each) => `${each.host}: ${each.answer}, ${each.before} → ${each.after} bytes queued`,
  );
  // Printed, not logged: the lab shows only warnings from its loggers.
  yield* Console.log(`reached: ${Arr.join(lines, "; ")}`);
  for (const each of seen) {
    assert.isAbove(each.after, each.before, `8211/udp not reached from ${each.host}`);
  }
});

/** `ServerPassword` in the settings file, as a command in the container reads it. */
const passwordIn = (settings: string) => /ServerPassword="([^"]*)"/u.exec(settings)?.[1];

const palworld = () =>
  Shipped.live(() =>
    Effect.gen(function* () {
      // Players need the game port only: no admin port is ever published.
      const recipe = yield* Shipped.shipped("palworld");
      assert.deepStrictEqual(
        Arr.map(recipe.ports, (port) => `${port.containerPort}/${port.protocol}`),
        ["8211/udp"],
      );
      const made = yield* Shipped.madeFrom("palworld", {
        values: { MAX_PLAYERS: "5", JOIN_PASSWORD },
        ports: PALWORLD_PORTS,
        capGiB: 12,
        within: "15 minutes",
      });
      const { scene, unit } = made;
      let container = yield* Lab.serverOf(unit.id);
      const started = yield* Lab.logsOf(container);
      assert.include(started, "Running Palworld dedicated server on :8211");
      assert.notInclude(started, "sentry.io", "the Sentry reporter is off");
      yield* reachedFromOutside(container);

      // The first autosave writes the world, 30 s after it is ready: a stop before it loses it.
      const saved = yield* Lab.eventually(
        Effect.filterOrFail(
          Lab.exec(container, ["find", SAVED, "-name", "Level.sav", "-size", "+0"]),
          Str.includes("Level.sav"),
          () => "no world saved yet",
        ),
        { within: "2 minutes", every: "2 seconds" },
      );
      const world = /SaveGames\/0\/(\w+)\/Level\.sav/u.exec(saved)?.[1];
      assert.isDefined(world, "a world was saved");
      const running = yield* Lab.exec(container, ["cat", SETTINGS]);
      assert.strictEqual(passwordIn(running), JOIN_PASSWORD, "the password reached the file");

      const run = yield* Shipped.stoppedRun(scene, unit.id);
      assert.include(run.logs, "RequestExit", "asked to exit, not killed");
      Shipped.exitedCleanly(run, "143");

      // Stopped, the owner turns the REST API on and names the server, as in the file browser: the
      // game rewrote the file as it stopped, so an edit made while it ran would be gone.
      const { Spec } = yield* Lab.inspect(container);
      const saves = Spec.mounts.find(({ destination }) => SETTINGS.startsWith(`${destination}/`));
      const settings = `${saves?.source ?? ""}${SETTINGS.slice(saves?.destination.length ?? 0)}`;
      const fs = yield* FileSystem.FileSystem;
      const stopped = yield* fs.readFileString(settings);
      assert.strictEqual(passwordIn(stopped), JOIN_PASSWORD, "the game kept the password");
      yield* Lab.host("sed", [
        "-i",
        `s/RESTAPIEnabled=False/RESTAPIEnabled=True/; s/AdminPassword=""/AdminPassword="${ADMIN}"/; s/ServerName="[^"]*"/ServerName="alloco-lab"/`,
        settings,
      ]);

      // The owner's edit of start.sh stays through a start, an update and a reinstall.
      const startFile = `${saves?.source ?? ""}/start.sh`;
      yield* Lab.host("sed", ["-i", "$a # mine", startFile]);
      const mine = yield* Effect.map(fs.readFileString(startFile), Str.trim);

      const expected = { servername: "alloco-lab", worldguid: world ?? "", players: 5 };
      const kept = Effect.fn("kept")(function* (at: string, after: string) {
        const seen = yield* worldOf(at);
        assert.deepStrictEqual(seen, expected, `its world and settings ${after}`);
        const settings = yield* Lab.exec(at, ["cat", SETTINGS]);
        assert.strictEqual(passwordIn(settings), JOIN_PASSWORD, `its password ${after}`);
        const start = yield* Lab.exec(at, ["cat", "/data/start.sh"]);
        assert.strictEqual(start, mine, `its start.sh ${after}`);
      });
      container = yield* Shipped.startedAgain(made);
      yield* kept(container, "after a stop");

      container = yield* Shipped.updated(made);
      yield* kept(container, "after an update");
      const listed = yield* scene
        .send(`/v1/projects/${scene.project.id}/backups`, { cookie: scene.cookie })
        .pipe(Effect.flatMap((sent) => as(Backups.BackupList)(sent.json)));
      const backups = Arr.filter(
        listed.backups,
        (backup) => backup.volume.id === made.volumeId && backup.state === "done",
      );
      assert.isNotEmpty(backups, "the update backed the volume up first");

      // A reinstall wipes nothing here: it checks the install against Steam.
      yield* Shipped.ranRecipe(scene, unit.id, "reinstall");
      yield* Shipped.ready(scene, unit.id);
      container = yield* Lab.serverOf(unit.id);
      yield* kept(container, "after a reinstall");
      yield* Lab.noLockOrderViolations;
    }),
  );

layer(Lab.platform, { excludeTestServices: true })("Palworld recipe", (it) => {
  it.effect(
    "Palworld keeps its world, settings and password through a stop, an update and a reinstall",
    palworld,
  );
});
