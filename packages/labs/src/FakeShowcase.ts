/**
 * A showcase seed for the fake node (`ALLOCO_FAKE_SEED=showcase`): an organisation shaped like
 * the one xpdustry runs on alloco, for the README's screenshot and the panel's fleet tests. Names,
 * ports and limits follow the real thing; people, secrets and every value are made up.
 */
import { Access, type Catalog, type Ids, Ownership } from "@alloco/contract";
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import { FakeEngineControl } from "@alloco/runtime/engine/FakeEngine.ts";
import { Label } from "@alloco/runtime/engine/Labels.ts";
import * as FakeHost from "@alloco/runtime/host/FakeHost.ts";
import { hostGid, hostUid } from "@alloco/runtime/host/Ownership.ts";
import { Memberships } from "@alloco/server/access/Memberships.ts";
import { Organisations } from "@alloco/server/access/Organisations.ts";
import { People } from "@alloco/server/access/People.ts";
import type * as PrincipalLoader from "@alloco/server/access/PrincipalLoader.ts";
import { BackupPolicies } from "@alloco/server/backups/BackupPolicies.ts";
import { Backups } from "@alloco/server/backups/Backups.ts";
import { Integrations } from "@alloco/server/catalog/Integrations.ts";
import { Projects } from "@alloco/server/catalog/Projects.ts";
import { Units } from "@alloco/server/catalog/Units.ts";
import type * as DnsCheck from "@alloco/server/domains/DnsCheck.ts";
import { Domains } from "@alloco/server/domains/Domains.ts";
import { OperationRunner } from "@alloco/server/ops/OperationRunner.ts";
import { fetchVolume, type VolumeRecord } from "@alloco/server/storage/VolumeRows.ts";
import { Volumes } from "@alloco/server/storage/Volumes.ts";
import * as ReadDb from "@alloco/server/store/ReadDb.ts";
import { UnitChanges } from "@alloco/server/units/UnitChanges.ts";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";

const GiB = 1024 * 1024 * 1024;

export const ORGANISATION = {
  name: "xpdustry",
  budget: { cpuMillis: null, memoryMiB: 48 * 1024, diskMiB: 250 * 1000 },
} as const;

interface Server {
  readonly name: string;
  readonly image: string;
  readonly memoryMiB: number;
  /** Size and mount of its one volume. */
  readonly volume?: readonly [gib: number, target: string];
  readonly ports?: ReadonlyArray<Catalog.PortCreate>;
  readonly domains?: ReadonlyArray<string>;
  readonly secret?: string;
  readonly after?: ReadonlyArray<string>;
  readonly stopped?: boolean;
  /** A game: it has a console, and files like a Mindustry server's. */
  readonly game?: boolean;
}

const http = (containerPort: number): Catalog.PortCreate => ({
  containerPort,
  protocol: "tcp",
  http: true,
});
const internal = (containerPort: number): Catalog.PortCreate => ({
  containerPort,
  protocol: "tcp",
});
const published = (port: number, protocol: "tcp" | "udp" = "tcp"): Catalog.PortCreate => ({
  containerPort: port,
  protocol,
  hostPort: port,
});

const mindustry = (name: string, port: number, stopped = false): Server => ({
  name,
  image: "eclipse-temurin:25-jre",
  memoryMiB: name === "hub" ? 1024 : 3072,
  volume: [name === "hub" ? 2 : 4, "/data"],
  ports: [published(port), published(port, "udp")],
  after: ["database"],
  stopped,
  game: true,
});

const database = (name: string, image: string, gib: number, port: number): Server => ({
  name,
  image,
  memoryMiB: 1024,
  volume: [gib, "/var/lib/data"],
  ports: [internal(port)],
  secret: "ROOT_PASSWORD",
});

const store = (name: string): Server => ({
  name,
  image: `grafana/${name}:3.2.0`,
  memoryMiB: 1024,
  volume: [10, "/data"],
  secret: "S3_SECRET_KEY",
});

const PROJECTS: Readonly<Record<string, ReadonlyArray<Server>>> = {
  mindustry: [
    database("database", "mariadb:11", 10, 3306),
    mindustry("hub", 50010),
    mindustry("survival", 50011),
    mindustry("sandbox", 50012),
    mindustry("attack", 50013),
    mindustry("pvp", 50014),
    mindustry("tower", 50018),
    mindustry("backend", 50020),
    mindustry("testing", 50016, true),
    mindustry("testing-be", 50017, true),
    { ...mindustry("xpdustry-event-proxy-1", 50022), memoryMiB: 256, volume: [1, "/data"] },
  ],
  auth: [
    database("postgres", "postgres:17", 5, 5432),
    {
      name: "keycloak",
      image: "quay.io/keycloak/keycloak:26.4",
      memoryMiB: 768,
      ports: [http(8080)],
      domains: ["auth.xpdustry.com"],
      secret: "KC_DB_PASSWORD",
      after: ["postgres"],
    },
  ],
  mail: [
    database("postgres", "postgres:17", 10, 5432),
    {
      name: "stalwart",
      image: "stalwartlabs/stalwart:v0.16.24",
      memoryMiB: 2048,
      volume: [10, "/var/lib/stalwart"],
      ports: [published(25), published(465), published(993), published(4190), http(8080)],
      domains: ["mail.xpdustry.com", "mta-sts.xpdustry.com", "autoconfig.xpdustry.com"],
      secret: "STALWART_DB_PASSWORD",
      after: ["postgres"],
    },
    {
      name: "webmail",
      image: "ghcr.io/example/webmail:latest",
      memoryMiB: 512,
      volume: [1, "/app/data"],
      ports: [http(3000)],
      domains: ["webmail.xpdustry.com"],
      secret: "SESSION_SECRET",
      after: ["stalwart"],
    },
  ],
  cloud: [
    { name: "valkey", image: "valkey/valkey:alpine", memoryMiB: 256, ports: [internal(6379)] },
    database("mariadb", "mariadb:lts", 10, 3306),
    {
      name: "nextcloud",
      image: "nextcloud:35-apache",
      memoryMiB: 1536,
      volume: [8, "/var/www/html"],
      ports: [http(80)],
      domains: ["cloud.xpdustry.com"],
      secret: "NC_S3_SECRET",
      after: ["mariadb", "valkey"],
    },
    { name: "cron", image: "nextcloud:35-apache", memoryMiB: 512, after: ["nextcloud"] },
  ],
  observability: [
    store("loki"),
    store("mimir"),
    store("tempo"),
    {
      name: "alloy-ingest",
      image: "grafana/alloy:v1.20.1",
      memoryMiB: 512,
      after: ["loki", "mimir", "tempo"],
    },
    {
      name: "grafana",
      image: "grafana/grafana:13.2.3",
      memoryMiB: 1024,
      volume: [2, "/var/lib/grafana"],
      ports: [http(3000)],
      domains: ["grafana.xpdustry.com"],
      secret: "GF_SECURITY_ADMIN_PASSWORD",
      after: ["loki", "mimir", "tempo"],
    },
    {
      name: "telemetry",
      image: "caddy:2.11.7-alpine",
      memoryMiB: 128,
      ports: [http(8080)],
      domains: ["telemetry.xpdustry.com"],
      after: ["alloy-ingest"],
    },
  ],
  maven: [
    database("mariadb", "mariadb:lts", 4, 3306),
    {
      name: "reposilite",
      image: "dzikoysk/reposilite:3.6.9",
      memoryMiB: 1024,
      volume: [2, "/app/data"],
      ports: [http(8080)],
      domains: ["maven.xpdustry.com"],
      after: ["mariadb"],
    },
  ],
  storage: [
    {
      name: "rustfs",
      image: "rustfs/rustfs:1.0.7",
      memoryMiB: 4096,
      volume: [100, "/data"],
      ports: [internal(9000), http(9001)],
      domains: ["storage.xpdustry.com"],
      secret: "RUSTFS_SECRET_KEY",
    },
  ],
  extra: [
    {
      name: "discord-mad",
      image: "ghcr.io/example/discord-mad:latest",
      memoryMiB: 256,
      volume: [0.5, "/data"],
      secret: "DISCORD_TOKEN",
    },
    {
      name: "xpdustry-website",
      image: "ghcr.io/example/xpdustry-website:latest",
      memoryMiB: 256,
      ports: [http(3000)],
      domains: ["xpdustry.com", "www.xpdustry.com"],
    },
  ],
  moderation: [
    {
      name: "moderation",
      image: "ghcr.io/example/moderation:latest",
      memoryMiB: 3072,
      volume: [10, "/data"],
      ports: [http(8080)],
      domains: ["moderation.xpdustry.com"],
      secret: "MODERATION_HF_TOKEN",
    },
  ],
};

export const IMAGES = [
  ...new Set(
    Object.values(PROJECTS)
      .flat()
      .map((server) => server.image),
  ),
];

const GAME_DIRECTORIES = [
  "config",
  "config/mods",
  "config/maps",
  "config/saves",
  "config/logs",
  "config/distributor",
];

/** What a Mindustry server keeps next to its jar. */
const gameFiles = (server: string): Readonly<Record<string, string>> => ({
  "server-release.jar": "a fake jar",
  "config/mods/distributor.jar": "a fake jar",
  "config/mods/imperium.jar": "a fake jar",
  "config/maps/frozen-forest.msav": "a fake map",
  "config/saves/0.msav": "a fake save",
  "config/logs/log-0.txt": "[I] Server loaded. Type 'help' for help.\n",
  "config/distributor/config.yaml": `# distributor: server identity and moderation
server-name: ${server}
max-players: 24
auto-save:
  enabled: true
  interval: 5m
`,
});

const seedFiles = Effect.fn("FakeShowcase.seedFiles")(function* (
  volume: VolumeRecord,
  server: Server,
) {
  const host = yield* FakeHost.FakeHostControl;
  const { allocation } = yield* (yield* ReadDb.ReadDb).read(fetchVolume(volume.id));
  if (allocation === null) return;
  if (server.game === true) {
    const owner = { uid: hostUid(1000), gid: hostGid(1000) };
    for (const path of GAME_DIRECTORIES) {
      yield* host.addDirectory(`${allocation.directory}/${path}`);
    }
    for (const [path, text] of Object.entries(gameFiles(server.name))) {
      yield* host.addFile(`${allocation.directory}/${path}`, new TextEncoder().encode(text), owner);
    }
  }
  yield* host.setUsage(allocation.directory, {
    bytesUsed: Math.round(volume.capBytes * 0.4),
    inodesUsed: 4000,
  });
});

/** What creating `server` asks for; `ids` names the servers made before it in its project. */
const unitInput = (server: Server, ids: ReadonlyMap<string, Ids.UnitId>): Catalog.UnitCreate => ({
  name: server.name,
  kind: "app",
  process: {
    image: server.image,
    user: { uid: Ownership.containerUid(1000), gid: Ownership.containerGid(1000) },
    ...(server.game === true ? { console: true, workingDir: "/data" } : {}),
  },
  limits: { cpuMillis: 1000, memoryMiB: server.memoryMiB, pidsLimit: 512 },
  mounts:
    server.volume === undefined
      ? []
      : [
          {
            create: { name: `${server.name}-data`, capBytes: server.volume[0] * GiB },
            target: server.volume[1],
          },
        ],
  ports: server.ports ?? [],
  startsAfter: (server.after ?? []).flatMap((name) => ids.get(name) ?? []),
  variables:
    server.secret === undefined
      ? []
      : [{ key: server.secret, kind: "secret", value: "not-a-real-secret" }],
  start: server.stopped !== true,
});

/** Creates `server` with its domains, and starts it unless it is a stopped one. */
const seedServer = Effect.fn("FakeShowcase.seedServer")(function* (
  admin: PrincipalLoader.Principal,
  project: Ids.ProjectId,
  dnsIntegrationId: Ids.IntegrationId,
  server: Server,
  ids: ReadonlyMap<string, Ids.UnitId>,
) {
  const domains = yield* Domains;
  const change = yield* (yield* UnitChanges).create(admin, project, unitInput(server, ids));
  const unit = change.unit.id;
  if (change.operationId !== null) {
    yield* (yield* OperationRunner).awaitOperation(change.operationId);
  }
  const port = (yield* (yield* Units).ports(admin, unit)).value.find((candidate) => candidate.http);
  for (const hostname of server.domains ?? []) {
    if (port === undefined) return yield* Effect.die(`${server.name} has no HTTP port`);
    yield* domains.claim(admin, unit, {
      portId: port.id,
      hostname,
      dnsIntegrationId,
      provisionDns: true,
    });
  }
  return unit;
});

/** Fills `org` with xpdustry's projects. */
export const seed = Effect.fn("FakeShowcase.seed")(function* (
  admin: PrincipalLoader.Principal,
  org: Ids.OrgId,
) {
  const organisations = yield* Organisations;
  for (const [fromPort, toPort] of [
    [25, 25],
    [465, 465],
    [993, 993],
    [4190, 4190],
    [50000, 50030],
  ] as const) {
    yield* organisations.addPortRange(admin, org, { fromPort, toPort });
  }
  const domains = yield* Domains;
  const verification = yield* domains.orgVerification(admin, org);
  yield* domains.setOrgVerification(admin, org, {
    revision: verification.value.revision,
    approvedDomains: ["xpdustry.com", "*.xpdustry.com"],
  });
  const cloudflare = yield* (yield* Integrations).create(admin, org, {
    name: "cloudflare-xpdustry.com",
    kind: "cloudflare",
    address: "xpdustry.com",
    credential: Redacted.make("not-a-real-token"),
  });
  const policy = yield* (yield* BackupPolicies).create(admin, org, {
    name: "offsite-daily",
    tiers: { daily: 7, weekly: 4, monthly: 6 },
    destination: { kind: "local" },
  });
  const users = yield* People;
  const memberships = yield* Memberships;
  for (const [username, role] of [
    ["glacier", Access.OWNER_ROLE_ID],
    ["kestrel", Access.OPERATOR_ROLE_ID],
  ] as const) {
    const password = Redacted.make("showcase-password");
    const { id } = yield* users.create(admin, { username, password });
    yield* memberships.grant(admin, { person: id, scope: `org:${org}`, role });
  }

  const projects = yield* Projects;
  const volumes = yield* Volumes;
  const backups = yield* Backups;
  const operations = yield* OperationRunner;
  const games: Array<Ids.UnitId> = [];
  for (const [name, servers] of Object.entries(PROJECTS)) {
    const project = yield* projects.create(admin, org, { name });
    const ids = new Map<string, Ids.UnitId>();
    for (const server of servers) {
      const unit = yield* seedServer(admin, project.id, cloudflare.id, server, ids);
      ids.set(server.name, unit);
      if (server.game === true) games.push(unit);
    }
    for (const volume of (yield* volumes.list(admin, project.id)).value) {
      const server = servers.find((each) => `${each.name}-data` === volume.name);
      if (server !== undefined) yield* seedFiles(volume, server);
      yield* volumes.setBackupPolicy(admin, volume.id, {
        backupPolicyId: policy.id,
        revision: volume.revision,
      });
      // The policy's first backup, taken now: the next one is a day away, so none starts mid-test.
      const first = yield* backups.scheduled(volume.id);
      yield* operations.awaitOperation(first);
    }
  }
  yield* liven(games);
});

const reply = (command: string) =>
  command.startsWith("say ")
    ? `\u001b[34m[I]\u001b[0m [Server]: ${command.slice(4)}`
    : "\u001b[31m[E]\u001b[0m Command not found. Type 'help' for help.";

/** Keeps the game servers talking: a line every few seconds, and an answer to each command. */
const liven = Effect.fn("FakeShowcase.liven")(function* (games: ReadonlyArray<Ids.UnitId>) {
  const engine = yield* Engine;
  const control = yield* FakeEngineControl;
  const answered = new Map<string, number>();
  let tick = 0;
  const pass = Effect.gen(function* () {
    tick += 1;
    for (const { id, labels, state } of yield* engine.listContainers()) {
      if (state !== "running" || !games.some((game) => game === labels[Label.unit])) continue;
      const typed = yield* control.stdinOf(id);
      const commands = typed
        .slice(answered.get(id) ?? 0)
        .flatMap((chunk) => new TextDecoder().decode(chunk).split("\n"))
        .filter((command) => command.trim() !== "");
      answered.set(id, typed.length);
      const lines = commands.map(reply);
      if (tick % 40 === 1) lines.push(`\u001b[34m[I]\u001b[0m Wave ${tick} has started.`);
      if (lines.length === 0) continue;
      const chunk = new TextEncoder().encode(lines.map((line) => `${line}\n`).join(""));
      yield* control.writeOutput(id, { stream: "stdout", chunk });
    }
  });
  yield* pass.pipe(Effect.ignore, Effect.repeat(Schedule.spaced("120 millis")), Effect.forkDetach);
});

const noRecords = () => Promise.reject(Object.assign(new Error("ENODATA"), { code: "ENODATA" }));

/** Answers DNS with the fake node's own addresses: the real hostnames never reach a resolver. */
export const resolver =
  (nodeAddresses: ReadonlyArray<string>): DnsCheck.Connect =>
  () => ({
    resolve4: () => Promise.resolve(nodeAddresses.filter((address) => !address.includes(":"))),
    resolve6: () => Promise.resolve(nodeAddresses.filter((address) => address.includes(":"))),
    resolveTxt: noRecords,
    resolveNs: (hostname) =>
      hostname === "xpdustry.com" ? Promise.resolve(["ns1.example.net"]) : noRecords(),
    resolveCname: noRecords,
  });
