/**
 * A showcase seed for the fake node (`ALLOCO_FAKE_SEED=showcase`): an organisation shaped like
 * the one xpdustry runs on alloco, for README and social screenshots.
 */
import { Access, type Catalog, type Ids, Ownership } from "@alloco/contract";
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import { FakeEngineControl } from "@alloco/runtime/engine/FakeEngine.ts";
import { Label } from "@alloco/runtime/engine/Labels.ts";
import * as FakeHost from "@alloco/runtime/host/FakeHost.ts";
import type { InvalidCredentials } from "@alloco/server/access/AccessErrors.ts";
import { Memberships } from "@alloco/server/access/Memberships.ts";
import { Organisations } from "@alloco/server/access/Organisations.ts";
import { People } from "@alloco/server/access/People.ts";
import type * as PrincipalLoader from "@alloco/server/access/PrincipalLoader.ts";
import * as BackupPolicies from "@alloco/server/backups/BackupPolicies.ts";
import { Backups } from "@alloco/server/backups/Backups.ts";
import { Integrations } from "@alloco/server/catalog/Integrations.ts";
import { Projects } from "@alloco/server/catalog/Projects.ts";
import { Units } from "@alloco/server/catalog/Units.ts";
import type * as DnsCheck from "@alloco/server/domains/DnsCheck.ts";
import { Domains } from "@alloco/server/domains/Domains.ts";
import { OperationRunner } from "@alloco/server/ops/OperationRunner.ts";
import { fetchVolume, type VolumeRecord } from "@alloco/server/storage/VolumeRows.ts";
import { Volumes } from "@alloco/server/storage/Volumes.ts";
import type { CommitFailure } from "@alloco/server/store/Commit.ts";
import * as ReadDb from "@alloco/server/store/ReadDb.ts";
import { UnitChanges } from "@alloco/server/units/UnitChanges.ts";
import { UnitReconciler } from "@alloco/server/units/UnitReconciler.ts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";

import * as FakeAccessLog from "./FakeAccessLog.ts";
import * as Core from "./FakeNodeCore.ts";

const GiB = 1024 * 1024 * 1024;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const HISTORY_DAYS = 132;

export const ORGANISATION = {
  name: "xpdustry",
  budget: { cpuMillis: null, memoryMiB: 48 * 1024, diskMiB: 250 * 1000 },
} as const;

type VolSpec = readonly [name: string, gib: number, target: string];
type VarSpec = readonly [key: string, value: string, secret?: true];

interface Server {
  readonly name: string;
  readonly image: string;
  readonly cpu: number;
  readonly memoryMiB: number;
  readonly cmd?: ReadonlyArray<string>;
  readonly workingDir?: string;
  readonly console?: boolean;
  readonly volumes?: ReadonlyArray<VolSpec>;
  readonly ports?: ReadonlyArray<Catalog.PortCreate>;
  readonly domains?: ReadonlyArray<string>;
  readonly vars?: ReadonlyArray<VarSpec>;
  readonly after?: ReadonlyArray<string>;
  readonly stopped?: boolean;
  readonly logs?: ReadonlyArray<string>;
}

interface Project {
  readonly name: string;
  readonly daysAgo: number;
  readonly servers: ReadonlyArray<Server>;
}

const sec = (key: string): VarSpec => [key, "not-a-real-secret", true];
const http = (containerPort: number): Catalog.PortCreate => ({
  containerPort,
  protocol: "tcp",
  http: true,
});
const internal = (containerPort: number): Catalog.PortCreate => ({
  containerPort,
  protocol: "tcp",
});
const pub = (containerPort: number, protocol: "tcp" | "udp" = "tcp"): Catalog.PortCreate => ({
  containerPort,
  protocol,
  hostPort: containerPort,
});
const svc = (
  name: string,
  image: string,
  cpu: number,
  memoryMiB: number,
  rest: Omit<Server, "name" | "image" | "cpu" | "memoryMiB"> = {},
): Server => ({ name, image, cpu, memoryMiB, ...rest });

const ANSI = {
  info: "\u001b[34m[I]\u001b[0m",
  warn: "\u001b[33m[W]\u001b[0m",
  err: "\u001b[31m[E]\u001b[0m",
};
const green = (text: string) => `\u001b[32m${text}\u001b[0m`;
const PLAYERS = ["Glacier", "Ruby", "Nova", "Pelican", "Atlas", "Frost", "Kestrel", "Vela"];
const MINDUSTRY_JAVA = [
  "java",
  "-Xms128m",
  "-Xmx2g",
  "-XX:+ExitOnOutOfMemoryError",
  "-XX:+UseG1GC",
  "-jar",
  "server-release.jar",
];

const mindustryLog = (mode: string, map: string, port: number, players: ReadonlyArray<string>) => [
  `${ANSI.info} Loaded 3 plugins: \u001b[33mdistributor\u001b[0m, \u001b[33mimperium\u001b[0m, \u001b[33mflex\u001b[0m`,
  `${ANSI.info} Server loaded. Type ${green("'help'")} for help.`,
  `${ANSI.info} Loading map \u001b[36m${map}\u001b[0m (${mode})`,
  `${ANSI.info} Opened a server on port ${green(String(port))}.`,
  `${ANSI.info} [imperium] Connected to backend, 6 servers online`,
  ...players.map(
    (p, i) => `${ANSI.info} ${green(p)} has connected. [${(i * 7919 + 4513).toString(16)}]`,
  ),
  `${ANSI.info} [chat] ${green(players[0] ?? "someone")}: gg, wave 30 incoming`,
  `${ANSI.warn} [flex] Slow tick: 41ms (core units: 212)`,
  `${ANSI.info} [chat] ${green(players[1] ?? "someone")}: need more silicon at the north core`,
  `${ANSI.info} Autosaved to slot 0.`,
  `${ANSI.info} Wave 30 has started. ${players.length} players online.`,
];

const mindustry = (
  name: string,
  port: number,
  mode: string,
  map: string,
  opts: {
    readonly stopped?: boolean;
    readonly udp?: boolean;
    readonly mem?: number;
    readonly gib?: number;
  } = {},
): Server =>
  svc(name, "eclipse-temurin:25-jre", 2000, opts.mem ?? (name === "hub" ? 1024 : 3072), {
    cmd: [...MINDUSTRY_JAVA, "config", "port", String(port)],
    workingDir: "/data",
    console: true,
    volumes: [[`${name}-data`, opts.gib ?? (name === "hub" ? 2 : 4), "/data"]],
    ports: opts.udp === false ? [pub(port)] : [pub(port), pub(port, "udp")],
    vars: [["HOME", "/data"]],
    after: ["database"],
    ...(opts.stopped === true ? { stopped: true } : {}),
    logs: mindustryLog(mode, map, port, PLAYERS.slice(port % 3, (port % 3) + 4)),
  });

const postgres = (gib: number): Server =>
  svc("postgres", "docker.io/library/postgres:17", 1000, 1024, {
    volumes: [["postgres-data", gib, "/var/lib/postgresql/data"]],
    ports: [internal(5432)],
    vars: [
      ["PGDATA", "/var/lib/postgresql/data/pgdata"],
      ["POSTGRES_DB", "app"],
      ["POSTGRES_USER", "app"],
      sec("POSTGRES_PASSWORD"),
    ],
    logs: [
      "PostgreSQL init process complete; ready for start up.",
      "LOG:  starting PostgreSQL 17.6 on x86_64-pc-linux-gnu",
      'LOG:  listening on IPv4 address "0.0.0.0", port 5432',
      "LOG:  database system is ready to accept connections",
      "LOG:  checkpoint complete: wrote 412 buffers (2.5%)",
    ],
  });

const PROJECTS: ReadonlyArray<Project> = [
  {
    name: "mindustry",
    daysAgo: 21,
    servers: [
      svc("database", "mariadb:11", 2000, 1536, {
        volumes: [["imperium-db-data", 10, "/var/lib/mysql"]],
        ports: [internal(3306)],
        vars: [
          ["MARIADB_DATABASE", "imperium"],
          ["MARIADB_USER", "imperium"],
          sec("MARIADB_ROOT_PASSWORD"),
        ],
        logs: ["[Note] mariadbd: ready for connections.", "Version: '11.8.3-MariaDB'  port: 3306"],
      }),
      mindustry("hub", 50010, "survival", "Hub"),
      mindustry("survival", 50011, "survival", "Frozen Forest"),
      mindustry("sandbox", 50012, "sandbox", "Groundzero"),
      mindustry("attack", 50013, "attack", "Ancient Caldera"),
      mindustry("pvp", 50014, "pvp", "Veins"),
      mindustry("tower", 50018, "survival", "Tower Defense"),
      mindustry("backend", 50020, "backend", "-", { udp: false }),
      mindustry("testing", 50016, "survival", "Testing Grounds", { stopped: true }),
      mindustry("testing-be", 50017, "backend", "-", { stopped: true }),
      mindustry("xpdustry-event-proxy-1", 50022, "survival", "Event", { mem: 256, gib: 1 }),
    ],
  },
  {
    name: "auth",
    daysAgo: 117,
    servers: [
      postgres(5),
      svc("keycloak", "quay.io/keycloak/keycloak:26.4", 2000, 768, {
        cmd: ["start", "--optimized"],
        ports: [http(8080)],
        domains: ["auth.xpdustry.com"],
        vars: [
          ["KC_DB", "postgres"],
          ["KC_DB_URL", "jdbc:postgresql://postgres:5432/app"],
          ["KC_DB_USERNAME", "app"],
          sec("KC_DB_PASSWORD"),
          ["KC_HOSTNAME", "https://auth.xpdustry.com"],
          ["KC_HTTP_ENABLED", "true"],
          ["KC_PROXY_HEADERS", "xforwarded"],
        ],
        after: ["postgres"],
        logs: [
          "INFO  [io.quarkus] Keycloak 26.4.2 on JVM started in 9.214s. Listening on: http://0.0.0.0:8080",
          "INFO  [io.quarkus] Profile prod activated.",
          "INFO  [org.keycloak.services] KC-SERVICES0009: Added user 'admin' to realm 'master'",
        ],
      }),
    ],
  },
  {
    name: "mail",
    daysAgo: 103,
    servers: [
      postgres(10),
      svc("stalwart", "docker.io/stalwartlabs/stalwart:v0.16.24", 2000, 2048, {
        volumes: [
          ["stalwart-config", 0.25, "/etc/stalwart"],
          ["stalwart-data", 10, "/var/lib/stalwart"],
        ],
        ports: [pub(25), pub(465), pub(993), pub(4190), http(8080)],
        domains: ["mail.xpdustry.com", "mta-sts.xpdustry.com", "autoconfig.xpdustry.com"],
        vars: [["STALWART_PUBLIC_URL", "https://mail.xpdustry.com"], sec("STALWART_DB_PASSWORD")],
        after: ["postgres"],
      }),
      svc("webmail", "ghcr.io/example/webmail:latest", 1000, 512, {
        volumes: [["webmail-data", 1, "/app/data"]],
        ports: [http(3000)],
        domains: ["webmail.xpdustry.com"],
        vars: [["APP_NAME", "xpdustry mail"], ["OAUTH_ENABLED", "true"], sec("SESSION_SECRET")],
        after: ["stalwart"],
      }),
    ],
  },
  {
    name: "cloud",
    daysAgo: 59,
    servers: [
      svc("valkey", "docker.io/valkey/valkey:alpine", 500, 256, { ports: [internal(6379)] }),
      svc("mariadb", "docker.io/library/mariadb:lts", 1000, 1024, {
        volumes: [["mariadb-data", 10, "/var/lib/mysql"]],
        ports: [internal(3306)],
        vars: [["MARIADB_AUTO_UPGRADE", "1"], sec("MARIADB_ROOT_PASSWORD")],
      }),
      svc("nextcloud", "docker.io/library/nextcloud:35-apache", 2000, 1536, {
        volumes: [["nextcloud-html", 8, "/var/www/html"]],
        ports: [http(80)],
        domains: ["cloud.xpdustry.com"],
        vars: [["PHP_MEMORY_LIMIT", "1G"], sec("NC_S3_SECRET")],
        after: ["mariadb", "valkey"],
      }),
      svc("cron", "docker.io/library/nextcloud:35-apache", 1000, 512, {
        cmd: ["/cron.sh"],
        vars: [["PHP_MEMORY_LIMIT", "1G"]],
        after: ["nextcloud"],
      }),
    ],
  },
  {
    name: "observability",
    daysAgo: 74,
    servers: [
      ...(["loki", "mimir", "tempo"] as const).map((name) =>
        svc(name, `grafana/${name}:3.2.0`, 1500, name === "mimir" ? 1536 : 1024, {
          volumes: [[`${name}-data`, 10, "/data"]],
          vars: [
            [`${name.toUpperCase()}_S3_ACCESS_KEY`, "observability"],
            sec(`${name.toUpperCase()}_S3_SECRET_KEY`),
          ],
        }),
      ),
      svc("alloy-ingest", "grafana/alloy:v1.20.1", 1000, 512, {
        vars: [sec("GRAFANA_METRICS_PASSWORD")],
        after: ["loki", "mimir", "tempo"],
      }),
      svc("grafana", "grafana/grafana:13.2.3", 1000, 1024, {
        volumes: [["grafana-data", 2, "/var/lib/grafana"]],
        ports: [http(3000)],
        domains: ["grafana.xpdustry.com"],
        vars: [["GF_SECURITY_ADMIN_USER", "admin"], sec("GF_SECURITY_ADMIN_PASSWORD")],
        after: ["loki", "mimir", "tempo"],
        logs: [
          'logger=settings level=info msg="Starting Grafana" version=13.2.3',
          'logger=http.server level=info msg="HTTP Server Listen" address=[::]:3000',
          'logger=ngalert.scheduler level=info msg="Starting scheduler" tickInterval=10s',
        ],
      }),
      svc("telemetry", "caddy:2.11.7-alpine", 250, 128, {
        ports: [http(8080)],
        domains: ["telemetry.xpdustry.com"],
        after: ["alloy-ingest"],
      }),
    ],
  },
  {
    name: "maven",
    daysAgo: 89,
    servers: [
      svc("mariadb", "docker.io/library/mariadb:12.3", 1000, 512, {
        volumes: [["mariadb-data", 4, "/var/lib/mysql"]],
        vars: [["MARIADB_DATABASE", "reposilite"], sec("MARIADB_PASSWORD")],
      }),
      svc("reposilite", "docker.io/dzikoysk/reposilite:3.6.9", 2000, 1024, {
        volumes: [["reposilite-data", 2, "/app/data"]],
        ports: [http(8080)],
        domains: ["maven.xpdustry.com"],
        vars: [["JAVA_OPTS", "-Xmx512m"]],
        after: ["mariadb"],
      }),
    ],
  },
  {
    name: "storage",
    daysAgo: 124,
    servers: [
      svc("rustfs", "docker.io/rustfs/rustfs:1.0.7", 1000, 4096, {
        volumes: [["rustfs-data", 100, "/data"]],
        ports: [internal(9000), http(9001)],
        domains: ["storage.xpdustry.com"],
        vars: [["RUSTFS_VOLUMES", "/data"], sec("RUSTFS_SECRET_KEY")],
      }),
    ],
  },
  {
    name: "extra",
    daysAgo: 44,
    servers: [
      svc("discord-mad", "ghcr.io/example/discord-mad:latest", 500, 256, {
        volumes: [["mad-data", 0.5, "/data"]],
        vars: [["MAD_DatabasePath", "/data/mad.db"], sec("MAD_DiscordToken")],
      }),
      svc("xpdustry-website", "ghcr.io/example/xpdustry-website:latest", 1000, 256, {
        ports: [http(3000)],
        domains: ["xpdustry.com", "www.xpdustry.com"],
      }),
    ],
  },
  {
    name: "moderation",
    daysAgo: 29,
    servers: [
      svc("moderation", "ghcr.io/example/moderation:latest", 2000, 3072, {
        volumes: [["moderation-data", 10, "/data"]],
        ports: [http(8080)],
        domains: ["moderation.xpdustry.com"],
        vars: [["JAVA_OPTS", "-Xmx2g"], sec("MODERATION_HF_TOKEN")],
      }),
    ],
  },
];

export const IMAGES = [
  ...new Set(
    PROJECTS.flatMap((p) =>
      p.servers.flatMap((s) => [s.image, s.image.replace(/^docker\.io\/(?:library\/)?/u, "")]),
    ),
  ),
];

const PEOPLE = [
  { username: "glacier", role: Access.OWNER_ROLE_ID, daysAgo: 126, project: null },
  { username: "kestrel", role: Access.OPERATOR_ROLE_ID, daysAgo: 20, project: "mindustry" },
] as const;

const RESTARTS: ReadonlyArray<readonly [project: string, server: string, hoursAgo: number]> = [
  ["auth", "keycloak", 9 * 24 + 3],
  ["mindustry", "hub", 5 * 24 + 7],
  ["observability", "grafana", 3 * 24 + 1],
  ["cloud", "nextcloud", 36],
  ["mindustry", "survival", 18],
  ["mindustry", "pvp", 11],
  ["extra", "xpdustry-website", 2],
];

const BACKUP_HOURS = [4 * 24 + 21, 3 * 24 + 21, 2 * 24 + 21, 24 + 21, 21];
const PORT_RANGES = [
  [25, 25],
  [465, 465],
  [993, 993],
  [4190, 4190],
  [50000, 50030],
] as const;

const mindustryFiles = (server: string): ReadonlyArray<Core.SeedFile> => [
  { path: "server-release.jar", ago: 9 * Core.DAY, size: 412_000 },
  { path: "config", ago: 2 * Core.MINUTE },
  { path: "config/mods", ago: 3 * Core.DAY },
  { path: "config/mods/distributor.jar", ago: 3 * Core.DAY, size: 96_000 },
  { path: "config/mods/imperium.jar", ago: 1 * Core.DAY, size: 188_000 },
  { path: "config/mods/flex.jar", ago: 6 * Core.DAY, size: 41_000 },
  { path: "config/maps", ago: 14 * Core.DAY },
  { path: "config/maps/frozen-forest.msav", ago: 14 * Core.DAY, size: 61_000 },
  { path: "config/maps/ancient-caldera.msav", ago: 14 * Core.DAY, size: 83_000 },
  { path: "config/maps/veins.msav", ago: 20 * Core.DAY, size: 52_000 },
  { path: "config/saves", ago: 2 * Core.MINUTE },
  { path: "config/saves/0.msav", ago: 2 * Core.MINUTE, size: 148_000 },
  { path: "config/saves/0-backup.msav", ago: 7 * Core.MINUTE, size: 147_000 },
  { path: "config/logs", ago: 1 * Core.MINUTE },
  {
    path: "config/logs/log-0.txt",
    ago: 1 * Core.MINUTE,
    content: "[I] Server loaded. Type 'help' for help.\n[I] Opened a server on port 6567.\n",
  },
  { path: "config/distributor", ago: 4 * Core.HOUR },
  {
    path: "config/distributor/config.yaml",
    ago: 4 * Core.HOUR,
    content: `# distributor: server identity and moderation\nserver-name: ${server}\nmax-players: 24\nlanguage: en\n\nauto-save:\n  enabled: true\n  interval: 5m\n  slots: 3\n\nvotes:\n  skip-wave: 60%\n  kick: 70%\n\nimperium:\n  backend: backend:50020\n  discord-bridge: true\n`,
  },
  { path: "config/settings.bin", ago: 2 * Core.MINUTE, size: 2_400 },
];

const fnv = (text: string) => {
  let hash = 0x81_1c_9d_c5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01_00_01_93) >>> 0;
  }
  return hash;
};

const unit01 = (text: string) => fnv(text) / 0x1_00_00_00_00;
const hex64 = (text: string) =>
  Array.from({ length: 8 }, (_, i) => fnv(`${i}:${text}`).toString(16).padStart(8, "0")).join("");

const usageOf = (name: string, capBytes: number) => ({
  bytesUsed: Math.round(capBytes * (0.2 + 0.45 * unit01(name))),
  inodesUsed: Math.round(400 + 9000 * unit01(`${name}/inodes`)),
});

export const imageOf = (ref: string) => {
  const repository = ref.replace(/[:@].*$/u, "");
  return {
    id: `sha256:${hex64(`id:${ref}`)}`,
    repoDigests: [`${repository}@sha256:${hex64(`digest:${ref}`)}`],
  };
};

const padded = new Set<string>();

export const backupBytes = (sources: ReadonlyArray<string>) => {
  const volume = [...padded].find((id) => sources.some((source) => source.includes(id)));
  return volume === undefined
    ? undefined
    : Math.round((128 + 24 * unit01(`${volume}/${sources.join()}`)) * 1024 * 1024);
};

const unitContainer = Effect.fn("FakeShowcase.unitContainer")(function* (unit: Ids.UnitId) {
  return (yield* (yield* Engine).listContainers()).find((c) => c.labels[Label.unit] === unit);
});

export type Travel = (ago: number) => Effect.Effect<void>;

export const makeClock = () => {
  const base = Clock.Clock.defaultValue();
  let offsetMs = HISTORY_DAYS * DAY_MS;
  const millis = () => base.currentTimeMillisUnsafe() - offsetMs;
  const nanos = () => base.currentTimeNanosUnsafe() - BigInt(offsetMs) * 1_000_000n;
  const clock: Clock.Clock = {
    currentTimeMillisUnsafe: millis,
    currentTimeMillis: Effect.sync(millis),
    currentTimeNanosUnsafe: nanos,
    currentTimeNanos: Effect.sync(nanos),
    monotonicTimeNanosUnsafe: () => base.monotonicTimeNanosUnsafe(),
    monotonicTimeNanos: base.monotonicTimeNanos,
    sleep: (duration) => base.sleep(duration),
  };
  const travel: Travel = (ago) =>
    Effect.sync(() => {
      offsetMs = Math.min(offsetMs, Math.max(0, ago));
    });
  return { clock, travel };
};

const unitInput = (server: Server, ids: ReadonlyMap<string, Ids.UnitId>): Catalog.UnitCreate => ({
  name: server.name,
  kind: "app",
  process: {
    image: server.image,
    user: { uid: Ownership.containerUid(1000), gid: Ownership.containerGid(1000) },
    ...(server.cmd === undefined ? {} : { cmd: server.cmd }),
    ...(server.workingDir === undefined ? {} : { workingDir: server.workingDir }),
    ...(server.console === true ? { console: true } : {}),
  },
  limits: { cpuMillis: server.cpu, memoryMiB: server.memoryMiB, pidsLimit: 512 },
  mounts: (server.volumes ?? []).map(([name, gib, target]) => ({
    create: { name, capBytes: Math.round(gib * GiB) },
    target,
  })),
  ports: server.ports ?? [],
  startsAfter: (server.after ?? []).flatMap((name) => {
    const id = ids.get(name);
    return id === undefined ? [] : [id];
  }),
  variables: (server.vars ?? []).map(([key, value, isSecret]) => ({
    key,
    kind: isSecret === true ? "secret" : "value",
    value,
  })),
  start: server.stopped !== true,
});

type MadeProjects = Map<
  string,
  { readonly project: Ids.ProjectId; readonly units: Map<string, Ids.UnitId> }
>;

type AdminAt = (ago: number) => Effect.Effect<PrincipalLoader.Principal>;

const configureOrg = Effect.fn("FakeShowcase.configureOrg")(function* (
  admin: PrincipalLoader.Principal,
  org: Ids.OrgId,
) {
  const organisations = yield* Organisations;
  for (const [fromPort, toPort] of PORT_RANGES) {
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
  const policy = yield* BackupPolicies.create(admin, org, {
    name: "offsite-daily",
    tiers: { daily: 7, weekly: 4, monthly: 6 },
    destination: { kind: "local" },
  });
  return { cloudflare, policy };
});

const joinPerson = Effect.fn("FakeShowcase.joinPerson")(function* (
  at: AdminAt,
  org: Ids.OrgId,
  made: MadeProjects,
  person: (typeof PEOPLE)[number],
) {
  const admin = yield* at(person.daysAgo * DAY_MS);
  const account = yield* (yield* People).create(admin, {
    username: person.username,
    password: Redacted.make("showcase-password"),
  });
  const project = person.project === null ? undefined : made.get(person.project)?.project;
  yield* (yield* Memberships).grant(admin, {
    person: account.id,
    scope: project === undefined ? `org:${org}` : `project:${project}`,
    role: person.role,
  });
});

const settleVolume = Effect.fn("FakeShowcase.settleVolume")(function* (
  admin: PrincipalLoader.Principal,
  policyId: Ids.BackupPolicyId,
  project: Project,
  volume: VolumeRecord,
) {
  if (project.name === "mindustry") {
    const game = project.servers.find((s) =>
      s.volumes?.some(([name, , target]) => target === "/data" && name === volume.name),
    );
    if (game !== undefined) {
      yield* Core.seedVolumeFiles(volume.id, mindustryFiles(game.name));
      if (game.name === "survival") padded.add(volume.id);
    }
  }
  const record = yield* (yield* ReadDb.ReadDb).read(fetchVolume(volume.id));
  if (record.allocation !== null) {
    yield* (yield* FakeHost.FakeHostControl).setUsage(
      record.allocation.directory,
      usageOf(volume.name, volume.capBytes),
    );
  }
  yield* (yield* Volumes).setBackupPolicy(admin, volume.id, {
    backupPolicyId: policyId,
    revision: volume.revision,
  });
});

const claimServerDomains = Effect.fn("FakeShowcase.claimServerDomains")(function* (
  admin: PrincipalLoader.Principal,
  cloudflareId: Ids.IntegrationId,
  unitId: Ids.UnitId,
  hostnames: ReadonlyArray<string> | undefined,
) {
  if (hostnames === undefined || hostnames.length === 0) return;
  const port = (yield* (yield* Units).ports(admin, unitId)).value.find((c) => c.http);
  if (port === undefined) return;
  const domains = yield* Domains;
  for (const hostname of hostnames) {
    yield* domains.claim(admin, unitId, {
      portId: port.id,
      hostname,
      dnsIntegrationId: cloudflareId,
      provisionDns: true,
    });
  }
});

const seedProject = Effect.fn("FakeShowcase.seedProject")(function* (
  admin: PrincipalLoader.Principal,
  org: Ids.OrgId,
  cloudflareId: Ids.IntegrationId,
  policyId: Ids.BackupPolicyId,
  spec: Project,
) {
  const project = yield* (yield* Projects).create(admin, org, { name: spec.name });
  const unitChanges = yield* UnitChanges;
  const runner = yield* OperationRunner;
  const ids = new Map<string, Ids.UnitId>();
  for (const server of spec.servers) {
    const change = yield* unitChanges.create(admin, project.id, unitInput(server, ids));
    ids.set(server.name, change.unit.id);
    if (change.operationId !== null) yield* runner.awaitOperation(change.operationId);
    yield* claimServerDomains(admin, cloudflareId, change.unit.id, server.domains);
  }
  for (const volume of (yield* (yield* Volumes).list(admin, project.id)).value) {
    yield* settleVolume(admin, policyId, spec, volume);
  }
  return { project: project.id, units: ids };
});

const runScheduledBackups = Effect.fn("FakeShowcase.runScheduledBackups")(function* (
  admin: PrincipalLoader.Principal,
  made: MadeProjects,
) {
  const volumes = yield* Volumes;
  const backups = yield* Backups;
  const runner = yield* OperationRunner;
  for (const { project } of made.values()) {
    for (const volume of (yield* volumes.list(admin, project)).value) {
      yield* Effect.ignore(Effect.flatMap(backups.scheduled(volume.id), runner.awaitOperation));
    }
  }
});

const replayHistory = Effect.fn("FakeShowcase.replayHistory")(function* (
  at: AdminAt,
  made: MadeProjects,
) {
  const events = [
    ...BACKUP_HOURS.map((hours) => ({ hours, kind: "backup" as const, project: "", server: "" })),
    ...RESTARTS.map(([project, server, hours]) => ({
      hours,
      kind: "restart" as const,
      project,
      server,
    })),
  ].toSorted((a, b) => b.hours - a.hours);
  const reconciler = yield* UnitReconciler;
  for (const event of events) {
    const admin = yield* at(event.hours * HOUR_MS);
    if (event.kind === "restart") {
      const unit = made.get(event.project)?.units.get(event.server);
      if (unit !== undefined) yield* Effect.ignore(reconciler.restart(admin, unit));
    } else {
      yield* runScheduledBackups(admin, made);
    }
  }
});

export const seed = Effect.fn("FakeShowcase.seed")(function* (
  signIn: Effect.Effect<PrincipalLoader.Principal, InvalidCredentials | CommitFailure>,
  org: Ids.OrgId,
  travel: Travel,
  accessLog: string,
) {
  const at: AdminAt = (ago) => Effect.andThen(travel(ago), Effect.orDie(signIn));
  const initialAdmin = yield* at((HISTORY_DAYS - 1) * DAY_MS);
  const { cloudflare, policy } = yield* configureOrg(initialAdmin, org);

  const made: MadeProjects = new Map();
  for (const person of PEOPLE.filter((p) => p.project === null)) {
    yield* joinPerson(at, org, made, person);
  }
  for (const spec of PROJECTS) {
    const admin = yield* at(spec.daysAgo * DAY_MS);
    const seeded = yield* seedProject(admin, org, cloudflare.id, policy.id, spec);
    made.set(spec.name, seeded);
  }
  for (const person of PEOPLE.filter((p) => p.project !== null)) {
    yield* joinPerson(at, org, made, person);
  }

  yield* replayHistory(at, made);
  yield* travel(0);

  yield* FakeAccessLog.write(
    accessLog,
    PROJECTS.flatMap((p) =>
      p.servers.flatMap((s) => {
        const unit = made.get(p.name)?.units.get(s.name);
        return unit === undefined || s.domains === undefined
          ? []
          : [{ unit, hostnames: s.domains }];
      }),
    ),
  );

  const consoles = PROJECTS.flatMap((p) =>
    p.servers.flatMap((server) => {
      const unit = made.get(p.name)?.units.get(server.name);
      return unit === undefined || server.logs === undefined || server.stopped === true
        ? []
        : [{ unit, server }];
    }),
  );
  yield* liven(consoles);
});

const AMBIENT: ReadonlyArray<(player: string, n: number) => string> = [
  (p, n) => `${ANSI.info} ${green(p)} has connected. [${(n * 7919 + 4513).toString(16).slice(-4)}]`,
  (p) => `${ANSI.info} ${green(p)} has disconnected.`,
  (p) => `${ANSI.info} [chat] ${green(p)}: anyone got thorium?`,
  (p) => `${ANSI.info} [chat] ${green(p)}: gg`,
  (p) => `${ANSI.info} [chat] ${green(p)}: building plastanium on the left`,
  (_, n) => `${ANSI.info} Wave ${31 + n} has started.`,
  () => `${ANSI.info} Autosaved to slot 0.`,
  (p) => `${ANSI.info} [imperium] ${green(p)} earned the achievement "Defender".`,
];

const reply = (command: string): ReadonlyArray<string> => {
  const [verb = "", ...rest] = command.trim().split(/\s+/u);
  if (verb === "say") return [`${ANSI.info} [Server]: ${rest.join(" ")}`];
  if (verb === "status") {
    return [
      `${ANSI.info} Status: playing on map Frozen Forest / Wave 34`,
      `${ANSI.info} 4 players online.`,
    ];
  }
  if (verb === "save") return [`${ANSI.info} Saved to slot ${rest[0] ?? "0"}.`];
  return verb === "" ? [] : [`${ANSI.err} Command not found. Type 'help' for help.`];
};

const liven = Effect.fn("FakeShowcase.liven")(function* (
  consoles: ReadonlyArray<{ readonly unit: Ids.UnitId; readonly server: Server }>,
) {
  const control = yield* FakeEngineControl;
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const write = (unit: Ids.UnitId, line: string) =>
    Effect.flatMap(unitContainer(unit), (container) =>
      container === undefined
        ? Effect.void
        : control.writeOutput(container.id, {
            stream: "stdout",
            chunk: encoder.encode(`${line}\n`),
          }),
    );
  for (const { unit, server } of consoles) {
    for (const line of server.logs ?? []) yield* write(unit, line);
  }
  const games = consoles.filter(({ server }) => server.console === true);
  const filmed = games.find(({ server }) => server.name === "survival");
  const said = new Map<Ids.UnitId, number>();
  let tick = 0;
  const ambient = Effect.gen(function* () {
    tick += 1;
    const game =
      tick % 2 === 0 && filmed !== undefined ? filmed : games[(tick >> 1) % games.length];
    if (game === undefined) return;
    const n = (said.get(game.unit) ?? 0) + 1;
    said.set(game.unit, n);
    const start = Math.floor(unit01(game.unit) * AMBIENT.length);
    const say = AMBIENT[(start + n * 3) % AMBIENT.length];
    const player =
      PLAYERS[Math.floor(unit01(`${game.unit}/${n}/player`) * PLAYERS.length)] ?? "Nova";
    if (say !== undefined)
      yield* write(game.unit, say(player, Math.floor((n - 1) / AMBIENT.length)));
  });
  const answered = new Map<string, number>();
  const echo = Effect.gen(function* () {
    for (const { unit } of games) {
      const container = yield* unitContainer(unit);
      if (container === undefined) continue;
      const typed = yield* control.stdinOf(container.id);
      const seen = answered.get(container.id) ?? 0;
      answered.set(container.id, typed.length);
      for (const chunk of typed.slice(seen)) {
        for (const command of decoder.decode(chunk).split("\n")) {
          for (const line of reply(command)) yield* write(unit, line);
        }
      }
    }
  });
  yield* Effect.forkDetach(
    ambient.pipe(Effect.ignore, Effect.repeat(Schedule.spaced("1400 millis"))),
  );
  yield* Effect.forkDetach(echo.pipe(Effect.ignore, Effect.repeat(Schedule.spaced("120 millis"))));
});

const noRecords = () => Promise.reject(Object.assign(new Error("ENODATA"), { code: "ENODATA" }));

export const resolver =
  (nodeAddresses: ReadonlyArray<string>): DnsCheck.Connect =>
  () => ({
    resolve4: (hostname) =>
      Promise.resolve(
        hostname.startsWith("ns")
          ? ["198.51.100.53"]
          : nodeAddresses.filter((address) => !address.includes(":")),
      ),
    resolve6: (hostname) =>
      hostname.startsWith("ns")
        ? noRecords()
        : Promise.resolve(nodeAddresses.filter((address) => address.includes(":"))),
    resolveTxt: noRecords,
    resolveNs: (hostname) =>
      hostname === "xpdustry.com" ? Promise.resolve(["ns1.example.net"]) : noRecords(),
    resolveCname: noRecords,
  });
