import { Catalog } from "@alloco/contract";
import { ConsoleBroker } from "@alloco/runtime/console/ConsoleBroker.ts";
import { as } from "@alloco/server/api/TestHttp.ts";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";

import * as TestNode from "#TestNode.ts";

import * as Lab from "./Lab.ts";
import * as Shipped from "./Shipped.ts";

const { exitedCleanly, madeFrom, secretsSet, startedAgain, updated } = Shipped;

// PostgreSQL ---------------------------------------------------------------------------------

/** `query` over TCP to the server's own address: the image trusts only its loopback. */
const sql = (container: string, address: string, password: string, query: string) =>
  Lab.execRun(container, [
    "env",
    `PGPASSWORD=${password}`,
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
      const { startedAt } = yield* Shipped.stateOf(container);
      yield* Shipped.backedUp(scene, made.volumeId);
      const after = yield* Shipped.stateOf(container);
      assert.strictEqual(after.startedAt, startedAt, "paused, not restarted");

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
        Lab.execRun(container, [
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
  const logs = yield* Lab.logsOf(container);
  assert.include(logs, "Ready to accept connections", "the log was read");
  assert.notInclude(logs, "dummy-", "a password reached the log");
});

const valkey = () =>
  Shipped.live(() =>
    Effect.gen(function* () {
      const made = yield* madeFrom("valkey", { projectSecrets: { VALKEY_PASSWORD: INHERITED } });
      const { scene, unit } = made;
      // It sets none of its own: the project's is the one that lets a client in below.
      const password = INHERITED;
      const cli = (container: string, secret: string, ...command: ReadonlyArray<string>) =>
        Lab.execRun(container, ["valkey-cli", "--no-auth-warning", "-a", secret, ...command]);
      let container = yield* Lab.serverOf(unit.id);
      yield* Shipped.listensOnBoth(container, 6379);
      const input = yield* Lab.exec(container, ["readlink", "/proc/1/fd/0"]);
      assert.strictEqual(input, "/dev/null", "no console to type in");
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

// Caddy --------------------------------------------------------------------------------------

class NotServed extends Schema.TaggedError<NotServed>()("NotServed", { said: Schema.String }) {}

const caddy = () =>
  Shipped.live(() =>
    Effect.gen(function* () {
      const made = yield* madeFrom("caddy");
      const { scene, unit } = made;
      let container = yield* Lab.serverOf(unit.id);
      yield* Shipped.listensOnBoth(container, 8080);
      const get = (path: string) =>
        Effect.map(
          Lab.execRun(container, ["wget", "-qO-", `http://127.0.0.1:8080${path}`]),
          ({ output }) => Str.trim(output),
        );
      const answers = (path: string, text: string) =>
        Lab.eventually(
          get(path).pipe(
            Effect.filterOrFail(Str.includes(text), (said) => NotServed.make({ said })),
          ),
          { within: "30 seconds", every: "500 millis" },
        );
      const edit = (script: string) => Lab.exec(container, ["sh", "-c", script]);
      yield* answers("/", "It works.");

      yield* edit("sed -i 's|file_server|respond /ping pong\\n\\tfile_server|' /srv/Caddyfile");
      yield* answers("/ping", "pong");
      yield* edit("cp /srv/Caddyfile /srv/good && echo 'nonsense {' >> /srv/Caddyfile");
      yield* Lab.eventually(
        Lab.logsOf(container).pipe(
          Effect.filterOrFail(Str.includes("unable to load latest config"), (said) =>
            NotServed.make({ said }),
          ),
        ),
        { within: "30 seconds", every: "500 millis" },
      );
      yield* answers("/ping", "pong");
      yield* edit("mv /srv/good /srv/Caddyfile && echo mine > /srv/www/index.html");

      const run = yield* Shipped.stoppedRun(scene, unit.id);
      exitedCleanly(run);
      container = yield* startedAgain(made);
      yield* answers("/ping", "pong");
      container = yield* updated(made);
      yield* answers("/ping", "pong");
      yield* answers("/", "mine");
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
      const file = yield* Lab.exec(container, ["cat", "/server/forwarding.secret"]);
      assert.strictEqual(file, secret, "the made-up secret reached its file");
      const toml = () => Lab.exec(container, ["cat", "/server/velocity.toml"]);
      const written = yield* toml();
      assert.include(written, 'player-info-forwarding-mode = "MODERN"');
      // The owner lists their own servers, which no restart, update or reinstall may undo.
      yield* Lab.exec(container, [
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
  const config = yield* Lab.exec(container, ["cat", "/config/serverconfig.txt"]);
  assert.include(config, "maxplayers=3\n");
  assert.isTrue(config.includes(`password=${JOIN_PASSWORD}\n`), "the password, verbatim");
  const mode = yield* Lab.exec(container, ["stat", "-c", "%a %u", "/config/serverconfig.txt"]);
  assert.strictEqual(mode, "400 1000");
  const [source] = Arr.filter(
    (yield* Lab.inspect(container)).Spec.mounts,
    (mount) => mount.destination === "/config/serverconfig.txt",
  );
  assert.isDefined(source, "the config is bound");
  const filesystem = yield* Lab.hostRun("stat", ["-f", "-c", "%T", source?.source ?? "/"]);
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
      const logs = yield* Lab.logsOf(container);
      assert.notInclude(logs, "dummy-join", "the password reached the log");
      // Every process's arguments, as the node's process list shows them.
      const processes = yield* Lab.exec(container, [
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
      const onVolume = yield* Lab.execRun(container, ["grep", "-rlF", "dummy-join", "/data"]);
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
      const after = yield* Lab.logsOf(container);
      assert.notInclude(after, "dummy-join", "the password reached the log");
      yield* Lab.noLockOrderViolations;
    }),
  );

layer(Lab.platform, {
  excludeTestServices: true,
  concurrent: true,
})("Catalogue recipes", (it) => {
  it.effect("PostgreSQL keeps its rows through a pause, a stop and an update on 18", postgresql);
  it.effect("MariaDB keeps its rows through a stop and an update on 12.3", mariadb);
  it.effect("Valkey keeps its keys through a stop and an update", valkey);
  it.effect("Caddy applies a saved Caddyfile, survives a broken one and keeps both", caddy);
  it.effect("Uptime Kuma keeps its admin through a stop and an update", uptimeKuma);
  it.effect.each([
    { slug: "grafana", secret: "GF_SECURITY_ADMIN_PASSWORD" },
    { slug: "loki", secret: null },
    { slug: "rustfs", secret: "RUSTFS_SECRET_KEY" },
  ] as const)(
    "$slug starts from its recipe and restarts with its data volume",
    ({ slug, secret }) =>
      Shipped.live(() =>
        Effect.gen(function* () {
          const made = yield* madeFrom(slug);
          if (secret !== null) {
            const value = yield* Shipped.revealed(made.scene, made.unit.id, secret);
            assert.match(value, /^[A-Za-z0-9]{24}$/u);
          }
          yield* Shipped.stoppedRun(made.scene, made.unit.id);
          yield* startedAgain(made);
          yield* Lab.noLockOrderViolations;
        }),
      ),
  );
  it.effect("Velocity forwards from the start and keeps the owner's velocity.toml", velocity);
  it.effect("Terraria gives a player a slot and keeps its world", terraria);
});
