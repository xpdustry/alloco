/**
 * The shipped recipes beyond Paper and Mindustry, against live upstreams (`pnpm test:recipes`).
 * Each is made from the seeded built-in as a person would, then used for real through its own
 * protocol, stopped, started again with its data, and updated.
 */
import { Catalog, type Ids } from "@alloco/contract";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";

import { as, jsonText } from "#api/TestHttp.ts";
import { ConsoleBroker } from "#console/ConsoleBroker.ts";
import * as TestStore from "#store/TestStore.ts";

import * as BuiltinRecipes from "../BuiltinRecipes.ts";
import * as TestNode from "../TestNode.ts";
import * as Lab from "./Lab.ts";
import * as Shipped from "./Shipped.ts";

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
const madeFrom = Effect.fn("Catalogue.madeFrom")(function* (
  slug: string,
  options: {
    readonly values?: Readonly<Record<string, string>>;
    readonly ports?: ReadonlyArray<Catalog.PortCreate>;
    readonly capGiB?: number;
    readonly within?: "15 minutes";
    /** Secrets the project sets before the server is made, which it then inherits. */
    readonly projectSecrets?: Readonly<Record<string, string>>;
  } = {},
) {
  const recipe = yield* Shipped.shipped(slug);
  yield* BuiltinRecipes.seed(BuiltinRecipes.DEFAULT_DIR);
  const scene = yield* TestNode.signedIn(`catalogue-${slug}`);
  if (options.projectSecrets !== undefined) {
    yield* secretsSet(scene, `/v1/projects/${scene.project.id}/variables`, options.projectSecrets);
  }
  const revision = yield* Shipped.seededRevision(scene, slug);
  yield* Lab.imageId(recipe.runtime.image);
  if (options.ports !== undefined) {
    const sent = yield* scene.send(`/v1/orgs/${scene.org}/port-ranges`, {
      method: "POST",
      cookie: scene.cookie,
      json: { fromPort: 31_000, toPort: 31_099 },
    });
    assert.strictEqual(sent.status, 201);
  }
  const startedAt = yield* Clock.currentTimeMillis;
  const unit = yield* Shipped.created(scene, {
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
  yield* Shipped.ready(scene, unit.id, options.within);
  yield* Shipped.measured(recipe, unit.id, (yield* Clock.currentTimeMillis) - startedAt);
  const [mount] = unit.config?.mounts ?? [];
  if (mount === undefined) return yield* Effect.die(`${slug} mounts no volume`);
  const made: Made = { unit, scene, volumeId: mount.volumeId };
  return made;
});

/** Sets each of `secrets` where none was set yet, at the project's or a server's `path`. */
const secretsSet = Effect.fn("Catalogue.secretsSet")(function* (
  scene: Made["scene"],
  path: string,
  secrets: Readonly<Record<string, string>>,
) {
  const sent = yield* scene.send(path, {
    method: "POST",
    cookie: scene.cookie,
    json: {
      edits: Arr.map(Object.entries(secrets), ([key, value]) => ({
        op: "set",
        kind: "secret",
        key,
        value,
        revision: null,
      })),
    },
  });
  const body = yield* jsonText(sent.json);
  assert.strictEqual(sent.status, 200, body);
});

/** Starts the server again, ready, and its new container. */
const startedAgain = Effect.fn("Catalogue.startedAgain")(function* (made: Made) {
  yield* TestNode.powered(made.scene, made.unit.id, "start");
  yield* Shipped.ready(made.scene, made.unit.id);
  return yield* Lab.serverOf(made.unit.id);
});

/** Runs the recipe's update, and the server is ready again: on a newer image digest or download. */
const updated = Effect.fn("Catalogue.updated")(function* (made: Made) {
  yield* Shipped.ranRecipe(made.scene, made.unit.id, "update");
  yield* Shipped.ready(made.scene, made.unit.id);
  return yield* Lab.serverOf(made.unit.id);
});

const exitedCleanly = (run: { readonly state: string }, code = "0") =>
  assert.strictEqual(run.state, `${code} false`, "exited by itself, not killed for memory");

// PostgreSQL ---------------------------------------------------------------------------------

/** `query` over TCP to the server's own address: the image trusts only its loopback. */
const sql = (container: string, address: string, password: string, query: string) =>
  Lab.dockerRun([
    "exec",
    "-e",
    `PGPASSWORD=${password}`,
    container,
    "psql",
    "-h",
    address,
    "-U",
    "postgres",
    "-d",
    "app",
    "-tAc",
    query,
  ]);

const postgresql = () =>
  Shipped.live(() =>
    Effect.gen(function* () {
      const made = yield* madeFrom("postgresql", { values: { POSTGRES_DB: "app" } });
      const { scene, unit } = made;
      let container = yield* Lab.serverOf(unit.id);
      yield* Shipped.listensOnBoth(container, 5432);
      const password = yield* Shipped.revealed(scene, unit.id, "POSTGRES_PASSWORD");
      assert.match(password, /^[A-Za-z0-9]{32}$/u);
      const wrote = yield* sql(
        container,
        unit.bridgeIp,
        password,
        "CREATE TABLE kept (word text); INSERT INTO kept VALUES ('hello')",
      );
      assert.strictEqual(wrote.code, 0, wrote.output);
      const refused = yield* sql(container, unit.bridgeIp, "wrong", "SELECT 1");
      assert.notStrictEqual(refused.code, 0, "a wrong password is refused");

      // A backup pauses a database: the same run keeps going.
      const startedAt = yield* Lab.docker([
        "inspect",
        "--format",
        "{{.State.StartedAt}}",
        container,
      ]);
      yield* Shipped.backedUp(scene, made.volumeId);
      const after = yield* Lab.docker(["inspect", "--format", "{{.State.StartedAt}}", container]);
      assert.strictEqual(after, startedAt, "paused, not restarted");

      const run = yield* Shipped.stoppedRun(scene, unit.id);
      assert.include(run.logs, "received fast shutdown request", "stopped by SIGINT");
      assert.include(run.logs, "database system is shut down");
      exitedCleanly(run);

      container = yield* startedAgain(made);
      const kept = yield* sql(container, unit.bridgeIp, password, "SELECT word FROM kept");
      assert.strictEqual(Str.trim(kept.output), "hello", "the row outlived the stop");
      container = yield* updated(made);
      const still = yield* sql(container, unit.bridgeIp, password, "SHOW server_version");
      assert.match(Str.trim(still.output), /^18\./u, "an update stays on 18");
      const again = yield* sql(container, unit.bridgeIp, password, "SELECT word FROM kept");
      assert.strictEqual(Str.trim(again.output), "hello", "the row outlived the update");
      yield* Lab.noLockOrderViolations;
    }),
  );

// MariaDB ------------------------------------------------------------------------------------

const mariadb = () =>
  Shipped.live(() =>
    Effect.gen(function* () {
      const made = yield* madeFrom("mariadb", { values: { MARIADB_DATABASE: "app" } });
      const { scene, unit } = made;
      const password = yield* Shipped.revealed(scene, unit.id, "MARIADB_ROOT_PASSWORD");
      const query = (container: string, secret: string, statement: string) =>
        Lab.dockerRun([
          "exec",
          container,
          "mariadb",
          "-uroot",
          `-p${secret}`,
          "-h",
          unit.bridgeIp,
          "app",
          "-N",
          "-e",
          statement,
        ]);
      let container = yield* Lab.serverOf(unit.id);
      yield* Shipped.listensOnBoth(container, 3306);
      const wrote = yield* query(
        container,
        password,
        "CREATE TABLE kept (word text); INSERT INTO kept VALUES ('hello')",
      );
      assert.strictEqual(wrote.code, 0, wrote.output);
      const refused = yield* query(container, "wrong", "SELECT 1");
      assert.notStrictEqual(refused.code, 0, "a wrong password is refused");

      const run = yield* Shipped.stoppedRun(scene, unit.id);
      assert.include(run.logs, "Shutdown complete");
      exitedCleanly(run);

      container = yield* startedAgain(made);
      const kept = yield* query(container, password, "SELECT word FROM kept");
      assert.strictEqual(Str.trim(kept.output), "hello", "the row outlived the stop");
      container = yield* updated(made);
      const version = yield* query(container, password, "SELECT VERSION()");
      assert.match(Str.trim(version.output), /^12\.3\./u, "an update stays on 12.3");
      const again = yield* query(container, password, "SELECT word FROM kept");
      assert.strictEqual(Str.trim(again.output), "hello", "the row outlived the update");
      yield* Lab.noLockOrderViolations;
    }),
  );

// Valkey -------------------------------------------------------------------------------------

/**
 * Dummy passwords with what Valkey's config parser misreads: a space, quotes, a backslash, a tab and
 * a line break, and one that starts like an option. Each holds `dummy-` so a log that shows one is
 * easy to find.
 */
const INHERITED = `dummy-inherited pass "q" back\\slash it's\tend`;
const EDITED = `--dummy-edited pass\nsecond 'line' "x"`;

/** `container`'s log, which the node shows as the server's, holds no password: Valkey prints a config line it cannot read. */
const keptQuiet = Effect.fn("Catalogue.keptQuiet")(function* (container: string) {
  const logs = yield* Lab.dockerRun(["logs", container]);
  assert.include(logs.output, "Ready to accept connections", "the log was read");
  assert.notInclude(logs.output, "dummy-", "a password reached the log");
});

const valkey = () =>
  Shipped.live(() =>
    Effect.gen(function* () {
      const made = yield* madeFrom("valkey", { projectSecrets: { VALKEY_PASSWORD: INHERITED } });
      const { scene, unit } = made;
      // It sets none of its own: the project's is the one that lets a client in below.
      const password = INHERITED;
      const cli = (container: string, secret: string, ...command: ReadonlyArray<string>) =>
        Lab.dockerRun([
          "exec",
          container,
          "valkey-cli",
          "--no-auth-warning",
          "-a",
          secret,
          ...command,
        ]);
      let container = yield* Lab.serverOf(unit.id);
      yield* Shipped.listensOnBoth(container, 6379);
      const stdin = yield* Lab.docker(["inspect", "--format", "{{.Config.OpenStdin}}", container]);
      assert.strictEqual(stdin, "false", "no console to type in");
      const set = yield* cli(container, password, "SET", "kept", "hello");
      assert.strictEqual(Str.trim(set.output), "OK");
      const refused = yield* cli(container, "wrong", "GET", "kept");
      assert.notInclude(refused.output, "hello", "a wrong password is refused");

      const run = yield* Shipped.stoppedRun(scene, unit.id);
      assert.include(run.logs, "ready to exit, bye bye");
      exitedCleanly(run);

      container = yield* startedAgain(made);
      const kept = yield* cli(container, password, "GET", "kept");
      assert.strictEqual(Str.trim(kept.output), "hello", "the key outlived the stop");
      container = yield* updated(made);
      const again = yield* cli(container, password, "GET", "kept");
      assert.strictEqual(Str.trim(again.output), "hello", "the key outlived the update");
      yield* keptQuiet(container);

      yield* secretsSet(scene, `/v1/units/${unit.id}/variables`, { VALKEY_PASSWORD: EDITED });
      yield* TestNode.powered(scene, unit.id, "restart");
      yield* Shipped.ready(scene, unit.id);
      container = yield* Lab.serverOf(unit.id);
      const edited = yield* cli(container, EDITED, "GET", "kept");
      assert.strictEqual(Str.trim(edited.output), "hello", "the edited password lets a client in");
      const old = yield* cli(container, INHERITED, "GET", "kept");
      assert.notInclude(old.output, "hello", "the old password no longer does");
      yield* keptQuiet(container);
      yield* Lab.noLockOrderViolations;
    }),
  );

// Uptime Kuma --------------------------------------------------------------------------------

/**
 * Speaks Socket.IO over HTTP long-polling to Uptime Kuma on 127.0.0.1:3001, as its web page does:
 * `setup PASSWORD` makes the admin, `login PASSWORD` signs in as it. Prints the event's answer.
 */
const KUMA = String.raw`
import http.client, json, sys, time
action, password = sys.argv[1], sys.argv[2]
def call(method, path, body=None):
    connection = http.client.HTTPConnection("127.0.0.1", 3001, timeout=40)
    connection.request(method, path, body, {"Content-Type": "text/plain;charset=UTF-8"} if body else {})
    response = connection.getresponse()
    text = response.read().decode()
    connection.close()
    return text
opened = call("GET", "/socket.io/?EIO=4&transport=polling")
path = "/socket.io/?EIO=4&transport=polling&sid=" + json.loads(opened[1:])["sid"]
call("POST", path, "40")
if action == "setup":
    event = ["setup", "admin", password]
else:
    event = ["login", {"username": "admin", "password": password, "token": ""}]
# Kuma listens for events only once its connection handler gets past its first await: an event
# sent before is dropped, so it goes again, under a new acknowledgement, until one is answered.
deadline = time.time() + 90
ack = 0
while time.time() < deadline:
    ack += 1
    call("POST", path, "42%d" % ack + json.dumps(event))
    asked = time.time()
    while time.time() < asked + 10:
        for packet in call("GET", path).split("\x1e"):
            if packet == "2":
                call("POST", path, "3")
            elif packet.startswith("43"):
                print(json.dumps(json.loads(packet[packet.index("["):])[0]))
                sys.exit(0)
print("no answer")
sys.exit(1)
`;

const decodeKuma = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Struct({ ok: Schema.Boolean })),
);

/** Whether Uptime Kuma took `action` with `password`. */
const kuma = (container: string, action: "setup" | "login", password: string) =>
  Lab.besideServer(container, KUMA, [action, password]).pipe(
    Effect.flatMap(decodeKuma),
    Effect.map((answer) => answer.ok),
  );

const uptimeKuma = () =>
  Shipped.live(() =>
    Effect.gen(function* () {
      const made = yield* madeFrom("uptime-kuma");
      const { scene, unit } = made;
      const ports = yield* scene
        .send(`/v1/units/${unit.id}/ports`, { cookie: scene.cookie })
        .pipe(Effect.flatMap((sent) => as(Catalog.PortList)(sent.json)));
      assert.deepStrictEqual(
        Arr.map(ports.ports, (port) => [port.containerPort, port.http, port.hostPort]),
        [[3001, true, null]],
        "its web port speaks HTTP, and nothing is published",
      );
      let container = yield* Lab.serverOf(unit.id);
      yield* Shipped.listensOnBoth(container, 3001);
      const password = "kuma-Admin-7f3c9e1d";
      const setUp = yield* kuma(container, "setup", password);
      assert.isTrue(setUp, "the admin was made");

      const run = yield* Shipped.stoppedRun(scene, unit.id);
      assert.include(run.logs, "Graceful shutdown successful");
      exitedCleanly(run);

      container = yield* startedAgain(made);
      const kept = yield* kuma(container, "login", password);
      assert.isTrue(kept, "the admin outlived the stop");
      const wrong = yield* kuma(container, "login", "wrong");
      assert.isFalse(wrong, "a wrong password is refused");
      container = yield* updated(made);
      const again = yield* kuma(container, "login", password);
      assert.isTrue(again, "the admin outlived the update");
      yield* Lab.noLockOrderViolations;
    }),
  );

// Velocity -----------------------------------------------------------------------------------

/** A Minecraft server list ping to 127.0.0.1:25565: prints the status the proxy answers. */
const STATUS_PING = String.raw`
import json, socket, struct
def varint(n):
    out = b""
    while True:
        byte, n = n & 0x7F, n >> 7
        out += bytes([byte | (0x80 if n else 0)])
        if not n:
            return out
def packet(body):
    return varint(len(body)) + body
class Reader:
    def __init__(self, sock):
        self.sock = sock
    def exactly(self, count):
        data = b""
        while len(data) < count:
            got = self.sock.recv(count - len(data))
            if not got:
                raise EOFError
            data += got
        return data
    def varint(self):
        value = shift = 0
        while True:
            byte = self.exactly(1)[0]
            value |= (byte & 0x7F) << shift
            shift += 7
            if not byte & 0x80:
                return value
with socket.create_connection(("127.0.0.1", 25565), timeout=10) as sock:
    host = b"localhost"
    handshake = b"\x00" + varint(772) + varint(len(host)) + host + struct.pack(">H", 25565) + varint(1)
    sock.sendall(packet(handshake) + packet(b"\x00"))
    reader = Reader(sock)
    reader.varint()
    assert reader.varint() == 0
    print(reader.exactly(reader.varint()).decode())
`;

const velocity = () =>
  Shipped.live(() =>
    Effect.gen(function* () {
      const made = yield* madeFrom("velocity", {
        ports: [{ containerPort: 25_565, protocol: "tcp", hostPort: 31_025 }],
      });
      const { scene, unit } = made;
      let container = yield* Lab.serverOf(unit.id);
      yield* Shipped.reachedFromOutside(scene, unit.id);
      const status = yield* Lab.besideServer(container, STATUS_PING);
      assert.include(status, '"name":"Velocity', "a client sees the proxy");

      const secret = yield* Shipped.revealed(scene, unit.id, "FORWARDING_SECRET");
      assert.match(secret, /^[A-Za-z0-9]{48}$/u);
      const file = yield* Lab.docker(["exec", container, "cat", "/server/forwarding.secret"]);
      assert.strictEqual(file, secret, "the made-up secret reached its file");
      const toml = () => Lab.docker(["exec", container, "cat", "/server/velocity.toml"]);
      const written = yield* toml();
      assert.include(written, 'player-info-forwarding-mode = "MODERN"');
      // The owner lists their own servers, which no restart, update or reinstall may undo.
      yield* Lab.docker([
        "exec",
        container,
        "sed",
        "-i",
        's/^lobby = .*/lobby = "survival:25565"/',
        "/server/velocity.toml",
      ]);
      const said = yield* Lab.ask(unit.id, "glist", "players are currently connected");
      assert.include(said, "0 players");

      const broker = yield* ConsoleBroker;
      const mark = (yield* broker.readAfter(unit.id, undefined, 1)).lastSeq;
      const run = yield* Shipped.stoppedRun(scene, unit.id);
      const page = yield* broker.readAfter(unit.id, mark, 5000);
      assert.isTrue(
        page.lines.some((line) => line.stream === "stdin" && Str.trim(line.text) === "end"),
        "the console was asked to end",
      );
      exitedCleanly(run);

      container = yield* startedAgain(made);
      const restarted = yield* toml();
      assert.include(restarted, 'lobby = "survival:25565"', "the edit outlived the stop");
      container = yield* updated(made);
      const updatedToml = yield* toml();
      assert.include(updatedToml, 'lobby = "survival:25565"', "the edit outlived the update");
      yield* Shipped.ranRecipe(scene, unit.id, "reinstall");
      yield* Shipped.ready(scene, unit.id);
      container = yield* Lab.serverOf(unit.id);
      const kept = yield* toml();
      assert.include(kept, 'lobby = "survival:25565"', "the edit outlived a reinstall");
      assert.include(kept, 'player-info-forwarding-mode = "MODERN"');
      const answered = yield* Lab.besideServer(container, STATUS_PING);
      assert.include(answered, '"name":"Velocity', "a client sees the proxy after a reinstall");
      yield* Lab.noLockOrderViolations;
    }),
  );

// Terraria -----------------------------------------------------------------------------------

/**
 * Joins Terraria at HOST:PORT as a player arriving from outside, up to a player slot: `HOST PORT
 * [PASSWORD]`. It asks with each protocol version from 329 (1.4.6.2's) up until the server stops
 * refusing the version, reads past packets it does not know (1.4.6 added 163), and gives the
 * server's password request PASSWORD. Prints the version and what came of it: `slot`, `password
 * asked`, or `refused` and why. When every version is refused it says the game moved past it. A
 * connection closed before any packet is tried again a few times: each refused one holds one of
 * the server's 8 slots a moment, and with none free the server closes a new one at once.
 */
const TERRARIA_JOIN = String.raw`
import socket, struct, sys, time
host, port = sys.argv[1], int(sys.argv[2])
password = sys.argv[3] if len(sys.argv) > 3 else None
WRONG_VERSION = b"LegacyMultiplayer.4"
VERSIONS = range(329, 450)
def string(text):
    data, n, out = text.encode(), len(text.encode()), b""
    while True:
        byte, n = n & 0x7F, n >> 7
        out += bytes([byte | (0x80 if n else 0)])
        if not n:
            return out + data
class Closed(Exception):
    pass
def join(version):
    family = socket.AF_INET6 if ":" in host else socket.AF_INET
    with socket.socket(family, socket.SOCK_STREAM) as sock:
        sock.settimeout(10)
        sock.connect((host, port))
        def send(kind, body):
            sock.sendall(struct.pack("<HB", len(body) + 3, kind) + body)
        def read(size):
            out = b""
            while len(out) < size:
                got = sock.recv(size - len(out))
                if not got:
                    raise (EOFError if spoke else Closed)("the server closed the connection")
                out += got
            return out
        send(1, string("Terraria%d" % version))
        asked, spoke = False, False
        while True:
            size = struct.unpack("<H", read(2))[0]
            body = read(size - 2)
            spoke = True
            kind = body[0]
            if kind == 2:
                return "refused " + body[1:].decode(errors="replace").strip("\x00\x02\x13 ")
            if kind == 3:
                return "slot"
            if kind == 37:
                if password is None or asked:
                    return "password asked"
                asked = True
                send(38, string(password))
def tried(version):
    for attempt in range(5):
        try:
            return join(version)
        except Closed:
            time.sleep(1)
    return join(version)
for version in VERSIONS:
    try:
        said = tried(version)
    except Exception as error:
        print(version, "no answer:", type(error).__name__, error)
        break
    if WRONG_VERSION.decode() not in said:
        print(version, said)
        break
else:
    print("every version from %d to %d refused: the game moved past what this client speaks"
          % (VERSIONS.start, VERSIONS.stop - 1))
`;

/**
 * A join password with what a config line or a command line would misread: a leading "-", which
 * Terraria's options take for another option, spaces, "=", quotes, "#", "\".
 */
const JOIN_PASSWORD = '-dummy-join pass = "q" #x\\y';
const TERRARIA_PORT = 31_077;

/** What a player at `host` gets, with `password` if the server asks for one. */
const joined = (host: string, password?: string) =>
  Effect.map(
    Lab.fromOutside(TERRARIA_JOIN, [
      host,
      String(TERRARIA_PORT),
      ...(password === undefined ? [] : [password]),
    ]),
    (said) => said.replace(/^\d+ /u, ""),
  );

/**
 * The server's config: the player limit and the password as given, read-only and the server's
 * alone, bound from the node's memory and never from a disk.
 */
const configInMemory = Effect.fn("Catalogue.configInMemory")(function* (container: string) {
  const config = yield* Lab.docker(["exec", container, "cat", "/config/serverconfig.txt"]);
  assert.include(config, "maxplayers=3\n");
  assert.isTrue(config.includes(`password=${JOIN_PASSWORD}\n`), "the password, verbatim");
  const mode = yield* Lab.docker([
    "exec",
    container,
    "stat",
    "-c",
    "%a %u",
    "/config/serverconfig.txt",
  ]);
  assert.strictEqual(mode, "400 1000");
  const [source] = Arr.filter(
    (yield* Lab.inspect(container)).HostConfig.Mounts ?? [],
    (mount) => mount.Target === "/config/serverconfig.txt",
  );
  assert.isDefined(source, "the config is bound");
  const filesystem = yield* Lab.hostRun("stat", ["-f", "-c", "%T", source?.Source ?? "/"]);
  assert.strictEqual(filesystem.output.trim(), "tmpfs", "the config is kept in memory");
});

const terraria = () =>
  Shipped.live(() =>
    Effect.gen(function* () {
      const made = yield* madeFrom("terraria", {
        values: { WORLD_SIZE: "1", MAX_PLAYERS: "3", JOIN_PASSWORD },
        ports: [{ containerPort: 7777, protocol: "tcp", hostPort: TERRARIA_PORT }],
        within: "15 minutes",
      });
      const { scene, unit } = made;
      let container = yield* Lab.serverOf(unit.id);
      // Its own IPv6 too, not a proxy on the node: what the project's other servers reach by name.
      yield* Shipped.listensOnBoth(container, 7777);
      yield* Shipped.reachedFromOutside(scene, unit.id);
      for (const host of ["127.0.0.1", "::1"]) {
        const unasked = yield* joined(host);
        assert.strictEqual(unasked, "password asked", `${host} is asked first`);
        const wrong = yield* joined(host, "nope");
        assert.strictEqual(wrong, "refused LegacyMultiplayer.1", `${host}: a wrong one is refused`);
        const right = yield* joined(host, JOIN_PASSWORD);
        assert.strictEqual(right, "slot", `${host} joins`);
      }
      const logs = yield* Lab.dockerRun(["logs", container]);
      assert.notInclude(logs.output, "dummy-join", "the password reached the log");
      // Every process's arguments, as the node's process list shows them.
      const processes = yield* Lab.docker([
        "exec",
        container,
        "sh",
        "-c",
        String.raw`for p in /proc/[0-9]*/cmdline; do tr '\0' ' ' < "$p"; echo; done`,
      ]);
      assert.include(
        processes,
        "TerrariaServer.bin.x86_64 -config /config/serverconfig.txt -ip ::",
        "on a dual-stack network",
      );
      assert.notInclude(processes, "dummy-join", "the password is in the process list");
      yield* configInMemory(container);
      const onVolume = yield* Lab.dockerRun([
        "exec",
        container,
        "grep",
        "-rlF",
        "dummy-join",
        "/data",
      ]);
      assert.strictEqual(onVolume.code, 1, `the password is on the volume: ${onVolume.output}`);

      const broker = yield* ConsoleBroker;
      const mark = (yield* broker.readAfter(unit.id, undefined, 1)).lastSeq;
      const run = yield* Shipped.stoppedRun(scene, unit.id);
      const page = yield* broker.readAfter(unit.id, mark, 5000);
      assert.isTrue(
        page.lines.some((line) => line.stream === "stdin" && Str.trim(line.text) === "exit"),
        "the console was asked to exit",
      );
      assert.include(run.logs, "Saving before exit");
      exitedCleanly(run);

      const before = (yield* broker.readAfter(unit.id, undefined, 1)).lastSeq;
      container = yield* startedAgain(made);
      const restarted = yield* broker.readAfter(unit.id, before, 5000);
      assert.isFalse(
        restarted.lines.some((line) => Str.includes("Creating world")(line.text)),
        "the world outlived the stop",
      );
      const beforeUpdate = (yield* broker.readAfter(unit.id, undefined, 1)).lastSeq;
      container = yield* updated(made);
      const afterUpdate = yield* broker.readAfter(unit.id, beforeUpdate, 5000);
      assert.isFalse(
        afterUpdate.lines.some((line) => Str.includes("Creating world")(line.text)),
        "the world outlived the update",
      );
      const rejoined = yield* joined("::1", JOIN_PASSWORD);
      assert.strictEqual(rejoined, "slot", "joins after an update");
      yield* configInMemory(container);
      const after = yield* Lab.dockerRun(["logs", container]);
      assert.notInclude(after.output, "dummy-join", "the password reached the log");
      yield* Lab.noLockOrderViolations;
    }),
  );

// Satisfactory -------------------------------------------------------------------------------

/** One call of Satisfactory's HTTPS API on 127.0.0.1:7777: `FUNCTION DATA [TOKEN]`. */
const SATISFACTORY_API = String.raw`
import json, ssl, sys, time, urllib.error, urllib.request
function, data = sys.argv[1], json.loads(sys.argv[2])
headers = {"Content-Type": "application/json"}
if len(sys.argv) > 3:
    headers["Authorization"] = "Bearer " + sys.argv[3]
request = urllib.request.Request(
    "https://127.0.0.1:7777/api/v1",
    data=json.dumps({"function": function, "data": data}).encode(),
    headers=headers,
)
# The server makes up its own certificate.
context = ssl._create_unverified_context()
# Loading a game, the server stops answering for a while: wait for it, never for a refusal.
deadline = time.time() + 90
while True:
    try:
        with urllib.request.urlopen(request, context=context, timeout=60) as response:
            print(response.read().decode() or "{}")
        break
    except urllib.error.HTTPError as refused:
        print(refused.read().decode() or "{}")
        break
    except OSError:
        if time.time() > deadline:
            raise
        time.sleep(2)
`;

const decodeJson = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown));

const Signed = Schema.Struct({ data: Schema.Struct({ authenticationToken: Schema.String }) });
const signedOf = Schema.decodeUnknownOption(Signed);

const State = Schema.Struct({
  data: Schema.Struct({ serverGameState: Schema.Struct({ activeSessionName: Schema.String }) }),
});
const decodeState = Schema.decodeUnknownEffect(State);

/** What Satisfactory's API answers `fn` with `data`, as `token` when given. */
const api = Effect.fn("Catalogue.api")(function* (
  container: string,
  fn: string,
  data: object = {},
  token?: string,
) {
  const json = yield* Lab.encodeJson(data);
  const said = yield* Lab.besideServer(container, SATISFACTORY_API, [
    fn,
    json,
    ...(token === undefined ? [] : [token]),
  ]);
  return yield* decodeJson(said);
});

/** The token an answer gives, if it gives one. */
const tokenOf = (answer: unknown) =>
  Option.getOrUndefined(Option.map(signedOf(answer), (signed) => signed.data.authenticationToken));

/** Players reach the game on 31007 over UDP and TCP alike, and its reliable port on 31008. */
const SATISFACTORY_PORTS: ReadonlyArray<Catalog.PortCreate> = [
  { containerPort: 7777, protocol: "udp", hostPort: 31_007 },
  { containerPort: 7777, protocol: "tcp", hostPort: 31_007 },
  { containerPort: 8888, protocol: "tcp", hostPort: 31_008 },
];

/**
 * Satisfactory's lightweight query on its UDP port, in hex: magic F6D5, "poll server state",
 * protocol 1, a cookie, and the terminator. The server answers with its state.
 */
const SATISFACTORY_POLL = "d5f60001010203040506070801";

const satisfactory = () =>
  Shipped.live(() =>
    Effect.gen(function* () {
      const made = yield* madeFrom("satisfactory", {
        ports: SATISFACTORY_PORTS,
        capGiB: 12,
        within: "15 minutes",
      });
      const { scene, unit } = made;
      // A second one keeping its reliable port private is refused before it installs anything.
      const revision = yield* Shipped.seededRevision(scene, "satisfactory");
      const refused = yield* scene.send(`/v1/projects/${scene.project.id}/units`, {
        method: "POST",
        cookie: scene.cookie,
        json: {
          name: "private",
          kind: "game",
          recipeRevisionId: revision,
          ports: [
            { containerPort: 7777, protocol: "udp", hostPort: 31_017 },
            { containerPort: 7777, protocol: "tcp", hostPort: 31_017 },
            { containerPort: 8888, protocol: "tcp" },
          ],
          mounts: [{ create: { name: "private-data", capBytes: GiB }, target: "/data" }],
          start: true,
        },
      });
      const said = yield* jsonText(refused.json);
      assert.strictEqual(refused.status, 422, said);
      assert.include(said, "needs its reliable port (8888/tcp) published");
      let container = yield* Lab.serverOf(unit.id);
      const started = yield* Lab.docker(["logs", container]);
      assert.include(
        started,
        "-ExternalReliablePort=31008",
        "the published port reached its start",
      );
      const health = yield* api(container, "HealthCheck", { ClientCustomData: "" });
      assert.deepInclude(health, { data: { health: "healthy", serverCustomData: "" } });

      // Claim it and start a game, as the Server Manager does.
      const password = "factory-Admin-4b2a";
      const unclaimed = yield* api(container, "PasswordlessLogin", {
        MinimumPrivilegeLevel: "InitialAdmin",
      });
      const initial = tokenOf(unclaimed);
      assert.isDefined(initial, "an unclaimed server lets the first player in");
      const claimed = yield* api(
        container,
        "ClaimServer",
        { ServerName: "alloco", AdminPassword: password },
        initial,
      );
      const admin = tokenOf(claimed);
      assert.isDefined(admin, "claimed");
      yield* api(container, "CreateNewGame", { NewGameData: { SessionName: "alloco" } }, admin);
      yield* api(container, "SaveGame", { SaveName: "alloco" }, admin);
      // The reliable port opens with a game, and says which port players are sent to.
      yield* Lab.eventually(
        Effect.filterOrFail(
          Lab.docker(["logs", container]),
          (logs) => /LogReliableMessaging:.*\b31008\b/u.test(logs),
          (logs) =>
            `not told its public port yet: ${Arr.join(
              Arr.filter(Str.split(logs, "\n"), (line) => /Command Line|LogReliable/u.test(line)),
              " | ",
            )}`,
        ),
        { within: "2 minutes", every: "2 seconds" },
      );
      // With a game loaded every port listens: the reliable one only then. It closes a client that
      // does not speak its protocol, beside the server too, so a cut would look the same there;
      // 7777 over TCP and UDP, which hold and answer, prove the path IPv6 clients take.
      yield* Shipped.reachedFromOutside(scene, unit.id, {
        udp: { 7777: SATISFACTORY_POLL },
        unproven: { 8888: "closes a client that does not speak its protocol, as beside it" },
      });

      const run = yield* Shipped.stoppedRun(scene, unit.id);
      assert.include(run.logs, "RequestExit(bForce=false", "asked to exit, not killed");
      exitedCleanly(run, "130");

      const signedIn = Effect.fn("signedIn")(function* (at: string) {
        const signed = yield* api(at, "PasswordLogin", {
          MinimumPrivilegeLevel: "Administrator",
          Password: password,
        });
        const token = tokenOf(signed);
        assert.isDefined(token, "the claim outlived the stop");
        const answer = yield* api(at, "QueryServerState", {}, token);
        const state = yield* decodeState(answer);
        assert.strictEqual(state.data.serverGameState.activeSessionName, "alloco", "the game too");
      });
      container = yield* startedAgain(made);
      yield* signedIn(container);
      const wrong = yield* api(container, "PasswordLogin", {
        MinimumPrivilegeLevel: "Administrator",
        Password: "wrong",
      });
      assert.isUndefined(tokenOf(wrong), "a wrong password is refused");
      container = yield* updated(made);
      yield* signedIn(container);
      yield* Lab.noLockOrderViolations;
    }),
  );

layer(TestStore.platform, { excludeTestServices: true })("Catalogue recipes", (it) => {
  it.effect("PostgreSQL keeps its rows through a pause, a stop and an update on 18", postgresql);
  it.effect("MariaDB keeps its rows through a stop and an update on 12.3", mariadb);
  it.effect("Valkey keeps its keys through a stop and an update", valkey);
  it.effect("Uptime Kuma keeps its admin through a stop and an update", uptimeKuma);
  it.effect("Velocity forwards from the start and keeps the owner's velocity.toml", velocity);
  it.effect("Terraria gives a player a slot and keeps its world", terraria);
  it.effect(
    "Satisfactory tells players its public port and keeps its claim and game",
    satisfactory,
  );
});
