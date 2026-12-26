/**
 * A showcase seed for the fake node (`ALLOCO_FAKE_SEED=showcase`): an organisation shaped like
 * the one xpdustry runs on alloco, for README and social screenshots. Names, images, ports and
 * limits follow the real thing; people, secrets, addresses and every value are made up.
 */
import { Access, type Catalog, type Ids, Ownership } from "@alloco/contract";
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import { FakeEngineControl } from "@alloco/runtime/engine/FakeEngine.ts";
import { Label } from "@alloco/runtime/engine/Labels.ts";
import * as FakeHost from "@alloco/runtime/host/FakeHost.ts";
import { hostGid, hostUid } from "@alloco/runtime/host/Ownership.ts";
import type { InvalidCredentials } from "@alloco/server/access/AccessErrors.ts";
import { Memberships } from "@alloco/server/access/MembershipService.ts";
import { Organisations } from "@alloco/server/access/OrganisationService.ts";
import { Users } from "@alloco/server/access/PeopleService.ts";
import type * as PrincipalLoader from "@alloco/server/access/PrincipalLoader.ts";
import { BackupPolicies } from "@alloco/server/backups/BackupPolicies.ts";
import { Backups } from "@alloco/server/backups/BackupService.ts";
import { Integrations } from "@alloco/server/catalog/IntegrationService.ts";
import { Projects } from "@alloco/server/catalog/ProjectService.ts";
import { Units } from "@alloco/server/catalog/UnitService.ts";
import type * as DnsCheck from "@alloco/server/domains/DnsCheck.ts";
import { Domains } from "@alloco/server/domains/DomainService.ts";
import { storedZip } from "@alloco/server/mods/FakeModSources.ts";
import { Mods } from "@alloco/server/mods/ModsService.ts";
import { OperationRunner } from "@alloco/server/ops/OperationRunner.ts";
import { fetchVolume, type VolumeRecord } from "@alloco/server/storage/VolumeRows.ts";
import { Volumes } from "@alloco/server/storage/VolumeService.ts";
import type { CommitFailure } from "@alloco/server/store/Commit.ts";
import * as ReadDb from "@alloco/server/store/ReadDb.ts";
import { UnitChanges } from "@alloco/server/units/UnitChanges.ts";
import { UnitReconciler } from "@alloco/server/units/UnitReconciler.ts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";

import * as FakeAccessLog from "./FakeAccessLog.ts";

const GiB = 1024 * 1024 * 1024;

export const ORGANISATION = {
  name: "xpdustry",
  budget: { cpuMillis: null, memoryMiB: 48 * 1024, diskMiB: 250 * 1000 },
} as const;

interface Server {
  readonly name: string;
  readonly image: string;
  readonly cpu: number;
  readonly memoryMiB: number;
  readonly cmd?: ReadonlyArray<string>;
  readonly workingDir?: string;
  readonly console?: boolean;
  readonly volumes?: ReadonlyArray<{
    readonly name: string;
    readonly gib: number;
    readonly target: string;
  }>;
  readonly ports?: ReadonlyArray<Catalog.PortCreate>;
  readonly domains?: ReadonlyArray<string>;
  readonly vars?: ReadonlyArray<readonly [key: string, value: string, secret?: boolean]>;
  readonly after?: ReadonlyArray<string>;
  readonly stopped?: boolean;
  readonly logs?: ReadonlyArray<string>;
}

interface Project {
  readonly name: string;
  readonly servers: ReadonlyArray<Server>;
}

const secret = (key: string): readonly [string, string, true] => [key, "not-a-real-secret", true];

const http = (port: number): Catalog.PortCreate => ({
  containerPort: port,
  protocol: "tcp",
  http: true,
});
const internal = (port: number): Catalog.PortCreate => ({ containerPort: port, protocol: "tcp" });
const published = (port: number, protocol: "tcp" | "udp" = "tcp"): Catalog.PortCreate => ({
  containerPort: port,
  protocol,
  hostPort: port,
});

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
  "\u001b[34m[I]\u001b[0m Loaded 3 plugins: \u001b[33mdistributor\u001b[0m, \u001b[33mimperium\u001b[0m, \u001b[33mflex\u001b[0m",
  "\u001b[34m[I]\u001b[0m Server loaded. Type \u001b[32m'help'\u001b[0m for help.",
  `\u001b[34m[I]\u001b[0m Loading map \u001b[36m${map}\u001b[0m (${mode})`,
  `\u001b[34m[I]\u001b[0m Opened a server on port \u001b[32m${port}\u001b[0m.`,
  "\u001b[34m[I]\u001b[0m [imperium] Connected to backend, 6 servers online",
  ...players.flatMap((player, index) => [
    `\u001b[34m[I]\u001b[0m \u001b[32m${player}\u001b[0m has connected. [${(index * 7919 + 4513).toString(16)}]`,
  ]),
  `\u001b[34m[I]\u001b[0m [chat] \u001b[32m${players[0] ?? "someone"}\u001b[0m: gg, wave 30 incoming`,
  "\u001b[33m[W]\u001b[0m [flex] Slow tick: 41ms (core units: 212)",
  `\u001b[34m[I]\u001b[0m [chat] \u001b[32m${players[1] ?? "someone"}\u001b[0m: need more silicon at the north core`,
  "\u001b[34m[I]\u001b[0m Autosaved to slot 0.",
  `\u001b[34m[I]\u001b[0m Wave 30 has started. ${players.length} players online.`,
];

const PLAYERS = ["Glacier", "Ruby", "Nova", "Pelican", "Atlas", "Frost", "Kestrel", "Vela"];

const mindustryServer = (
  name: string,
  port: number,
  mode: string,
  map: string,
  options: { readonly stopped?: boolean; readonly udp?: boolean } = {},
): Server => ({
  name,
  image: "eclipse-temurin:25-jre",
  cpu: 2000,
  memoryMiB: name === "hub" ? 1024 : 3072,
  cmd: [...MINDUSTRY_JAVA, "config", "port", String(port)],
  workingDir: "/data",
  console: true,
  volumes: [{ name: `${name}-data`, gib: name === "hub" ? 2 : 4, target: "/data" }],
  ports: options.udp === false ? [published(port)] : [published(port), published(port, "udp")],
  vars: [["HOME", "/data"]],
  after: ["database"],
  ...(options.stopped === true ? { stopped: true } : {}),
  logs: mindustryLog(mode, map, port, PLAYERS.slice(port % 3, (port % 3) + 4)),
});

const postgres = (gib: number): Server => ({
  name: "postgres",
  image: "docker.io/library/postgres:17",
  cpu: 1000,
  memoryMiB: 1024,
  volumes: [{ name: "postgres-data", gib, target: "/var/lib/postgresql/data" }],
  ports: [internal(5432)],
  vars: [
    ["PGDATA", "/var/lib/postgresql/data/pgdata"],
    ["POSTGRES_DB", "app"],
    ["POSTGRES_USER", "app"],
    secret("POSTGRES_PASSWORD"),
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
    servers: [
      {
        name: "database",
        image: "mariadb:11",
        cpu: 2000,
        memoryMiB: 1536,
        volumes: [{ name: "imperium-db-data", gib: 10, target: "/var/lib/mysql" }],
        ports: [internal(3306)],
        vars: [
          ["MARIADB_DATABASE", "imperium"],
          ["MARIADB_USER", "imperium"],
          secret("MARIADB_ROOT_PASSWORD"),
        ],
        logs: ["[Note] mariadbd: ready for connections.", "Version: '11.8.3-MariaDB'  port: 3306"],
      },
      mindustryServer("hub", 50010, "survival", "Hub"),
      mindustryServer("survival", 50011, "survival", "Frozen Forest"),
      mindustryServer("sandbox", 50012, "sandbox", "Groundzero"),
      mindustryServer("attack", 50013, "attack", "Ancient Caldera"),
      mindustryServer("pvp", 50014, "pvp", "Veins"),
      mindustryServer("tower", 50018, "survival", "Tower Defense"),
      mindustryServer("backend", 50020, "backend", "-", { udp: false }),
      mindustryServer("testing", 50016, "survival", "Testing Grounds", { stopped: true }),
      mindustryServer("testing-be", 50017, "backend", "-", { stopped: true }),
      {
        ...mindustryServer("xpdustry-event-proxy-1", 50022, "survival", "Event"),
        memoryMiB: 256,
        volumes: [{ name: "xpdustry-event-proxy-1-data", gib: 1, target: "/data" }],
      },
    ],
  },
  {
    name: "auth",
    servers: [
      postgres(5),
      {
        name: "keycloak",
        image: "quay.io/keycloak/keycloak:26.4",
        cpu: 2000,
        memoryMiB: 768,
        cmd: ["start", "--optimized"],
        ports: [http(8080)],
        domains: ["auth.xpdustry.com"],
        vars: [
          ["KC_DB", "postgres"],
          ["KC_DB_URL", "jdbc:postgresql://postgres:5432/app"],
          ["KC_DB_USERNAME", "app"],
          secret("KC_DB_PASSWORD"),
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
      },
    ],
  },
  {
    name: "mail",
    servers: [
      postgres(10),
      {
        name: "stalwart",
        image: "docker.io/stalwartlabs/stalwart:v0.16.24",
        cpu: 2000,
        memoryMiB: 2048,
        volumes: [
          { name: "stalwart-config", gib: 0.25, target: "/etc/stalwart" },
          { name: "stalwart-data", gib: 10, target: "/var/lib/stalwart" },
        ],
        ports: [published(25), published(465), published(993), published(4190), http(8080)],
        domains: ["mail.xpdustry.com", "mta-sts.xpdustry.com", "autoconfig.xpdustry.com"],
        vars: [
          ["STALWART_PUBLIC_URL", "https://mail.xpdustry.com"],
          secret("STALWART_DB_PASSWORD"),
        ],
        after: ["postgres"],
      },
      {
        name: "webmail",
        image: "ghcr.io/example/webmail:latest",
        cpu: 1000,
        memoryMiB: 512,
        volumes: [{ name: "webmail-data", gib: 1, target: "/app/data" }],
        ports: [http(3000)],
        domains: ["webmail.xpdustry.com"],
        vars: [["APP_NAME", "xpdustry mail"], ["OAUTH_ENABLED", "true"], secret("SESSION_SECRET")],
        after: ["stalwart"],
      },
    ],
  },
  {
    name: "cloud",
    servers: [
      {
        name: "valkey",
        image: "docker.io/valkey/valkey:alpine",
        cpu: 500,
        memoryMiB: 256,
        ports: [internal(6379)],
      },
      {
        name: "mariadb",
        image: "docker.io/library/mariadb:lts",
        cpu: 1000,
        memoryMiB: 1024,
        volumes: [{ name: "mariadb-data", gib: 10, target: "/var/lib/mysql" }],
        ports: [internal(3306)],
        vars: [["MARIADB_AUTO_UPGRADE", "1"], secret("MARIADB_ROOT_PASSWORD")],
      },
      {
        name: "nextcloud",
        image: "docker.io/library/nextcloud:35-apache",
        cpu: 2000,
        memoryMiB: 1536,
        volumes: [{ name: "nextcloud-html", gib: 8, target: "/var/www/html" }],
        ports: [http(80)],
        domains: ["cloud.xpdustry.com"],
        vars: [["PHP_MEMORY_LIMIT", "1G"], secret("NC_S3_SECRET")],
        after: ["mariadb", "valkey"],
      },
      {
        name: "cron",
        image: "docker.io/library/nextcloud:35-apache",
        cpu: 1000,
        memoryMiB: 512,
        cmd: ["/cron.sh"],
        vars: [["PHP_MEMORY_LIMIT", "1G"]],
        after: ["nextcloud"],
      },
    ],
  },
  {
    name: "observability",
    servers: [
      ...(["loki", "mimir", "tempo"] as const).map((name): Server => ({
        name,
        image: `grafana/${name}:3.2.0`,
        cpu: 1500,
        memoryMiB: name === "mimir" ? 1536 : 1024,
        volumes: [{ name: `${name}-data`, gib: 10, target: "/data" }],
        vars: [
          [`${name.toUpperCase()}_S3_ACCESS_KEY`, "observability"],
          secret(`${name.toUpperCase()}_S3_SECRET_KEY`),
        ],
      })),
      {
        name: "alloy-ingest",
        image: "grafana/alloy:v1.20.1",
        cpu: 1000,
        memoryMiB: 512,
        vars: [secret("GRAFANA_METRICS_PASSWORD")],
        after: ["loki", "mimir", "tempo"],
      },
      {
        name: "grafana",
        image: "grafana/grafana:13.2.3",
        cpu: 1000,
        memoryMiB: 1024,
        volumes: [{ name: "grafana-data", gib: 2, target: "/var/lib/grafana" }],
        ports: [http(3000)],
        domains: ["grafana.xpdustry.com"],
        vars: [["GF_SECURITY_ADMIN_USER", "admin"], secret("GF_SECURITY_ADMIN_PASSWORD")],
        after: ["loki", "mimir", "tempo"],
        logs: [
          'logger=settings level=info msg="Starting Grafana" version=13.2.3',
          'logger=http.server level=info msg="HTTP Server Listen" address=[::]:3000',
          'logger=ngalert.scheduler level=info msg="Starting scheduler" tickInterval=10s',
        ],
      },
      {
        name: "telemetry",
        image: "caddy:2.11.7-alpine",
        cpu: 250,
        memoryMiB: 128,
        ports: [http(8080)],
        domains: ["telemetry.xpdustry.com"],
        after: ["alloy-ingest"],
      },
    ],
  },
  {
    name: "maven",
    servers: [
      {
        name: "mariadb",
        image: "docker.io/library/mariadb:12.3",
        cpu: 1000,
        memoryMiB: 512,
        volumes: [{ name: "mariadb-data", gib: 4, target: "/var/lib/mysql" }],
        vars: [["MARIADB_DATABASE", "reposilite"], secret("MARIADB_PASSWORD")],
      },
      {
        name: "reposilite",
        image: "docker.io/dzikoysk/reposilite:3.6.9",
        cpu: 2000,
        memoryMiB: 1024,
        volumes: [{ name: "reposilite-data", gib: 2, target: "/app/data" }],
        ports: [http(8080)],
        domains: ["maven.xpdustry.com"],
        vars: [["JAVA_OPTS", "-Xmx512m"]],
        after: ["mariadb"],
      },
    ],
  },
  {
    name: "storage",
    servers: [
      {
        name: "rustfs",
        image: "docker.io/rustfs/rustfs:1.0.7",
        cpu: 1000,
        memoryMiB: 4096,
        volumes: [{ name: "rustfs-data", gib: 100, target: "/data" }],
        ports: [internal(9000), http(9001)],
        domains: ["storage.xpdustry.com"],
        vars: [["RUSTFS_VOLUMES", "/data"], secret("RUSTFS_SECRET_KEY")],
      },
    ],
  },
  {
    name: "extra",
    servers: [
      {
        name: "discord-mad",
        image: "ghcr.io/example/discord-mad:latest",
        cpu: 500,
        memoryMiB: 256,
        volumes: [{ name: "mad-data", gib: 0.5, target: "/data" }],
        vars: [["MAD_DatabasePath", "/data/mad.db"], secret("MAD_DiscordToken")],
      },
      {
        name: "xpdustry-website",
        image: "ghcr.io/example/xpdustry-website:latest",
        cpu: 1000,
        memoryMiB: 256,
        ports: [http(3000)],
        domains: ["xpdustry.com", "www.xpdustry.com"],
      },
    ],
  },
  {
    name: "moderation",
    servers: [
      {
        name: "moderation",
        image: "ghcr.io/example/moderation:latest",
        cpu: 2000,
        memoryMiB: 3072,
        volumes: [{ name: "moderation-data", gib: 10, target: "/data" }],
        ports: [http(8080)],
        domains: ["moderation.xpdustry.com"],
        vars: [["JAVA_OPTS", "-Xmx2g"], secret("MODERATION_HF_TOKEN")],
      },
    ],
  },
];

/** Each image as written and as the fake registry names it, without Docker Hub's prefixes. */
export const IMAGES = [
  ...new Set(
    PROJECTS.flatMap((project) =>
      project.servers.flatMap((server) => [
        server.image,
        server.image.replace(/^docker\.io\/(?:library\/)?/u, ""),
      ]),
    ),
  ),
];

const PEOPLE = [
  { username: "glacier", role: Access.OWNER_ROLE_ID, daysAgo: 126, project: null },
  { username: "kestrel", role: Access.OPERATOR_ROLE_ID, daysAgo: 20, project: "mindustry" },
] as const;

/** When each project went up, so the activity log and uptimes span the months xpdustry has run. */
const PROJECT_DAYS: Readonly<Record<string, number>> = {
  storage: 124,
  auth: 117,
  mail: 103,
  maven: 89,
  observability: 74,
  cloud: 59,
  extra: 44,
  moderation: 29,
  mindustry: 21,
};

/** Recent restarts, hours ago, so not every server has been up since the day it was made. */
const RESTARTS: ReadonlyArray<readonly [project: string, server: string, hoursAgo: number]> = [
  ["auth", "keycloak", 9 * 24 + 3],
  ["mindustry", "hub", 5 * 24 + 7],
  ["observability", "grafana", 3 * 24 + 1],
  ["cloud", "nextcloud", 36],
  ["mindustry", "survival", 18],
  ["mindustry", "pvp", 11],
  ["extra", "xpdustry-website", 2],
];

/** Nightly backups for the last few days, hours ago, before the one each volume takes at start-up. */
const BACKUP_HOURS = [4 * 24 + 21, 3 * 24 + 21, 2 * 24 + 21, 24 + 21, 21];

const MINUTE = 60;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const pluginJar = (name: string, version: string) =>
  storedZip({
    "plugin.json": `{"name":"${name}","displayName":"${name}","version":"${version}","main":"com.xpdustry.${name}.Plugin","minGameVersion":"146"}`,
  });

const TURRETS = "aurora-labs/frontier-turrets";

/** What a Mindustry server keeps next to its jar; `size` pads a file to look its part. */
const mindustryFiles = (
  server: string,
): ReadonlyArray<{
  readonly path: string;
  readonly ago: number;
  readonly content?: string;
  readonly size?: number;
  readonly bytes?: Uint8Array;
}> => [
  {
    path: "server-release.jar",
    ago: 9 * DAY,
    bytes: storedZip({ "version.properties": "type=official\nbuild=146\n" }),
  },
  { path: "config", ago: 2 * MINUTE },
  { path: "config/mods", ago: 3 * DAY },
  { path: "config/mods/distributor.jar", ago: 3 * DAY, bytes: pluginJar("distributor", "4.1.0") },
  { path: "config/mods/imperium.jar", ago: 1 * DAY, bytes: pluginJar("imperium", "2.3.7") },
  { path: "config/mods/flex.jar", ago: 6 * DAY, bytes: pluginJar("flex", "1.4.2") },
  { path: "config/maps", ago: 14 * DAY },
  { path: "config/maps/frozen-forest.msav", ago: 14 * DAY, size: 61_000 },
  { path: "config/maps/ancient-caldera.msav", ago: 14 * DAY, size: 83_000 },
  { path: "config/maps/veins.msav", ago: 20 * DAY, size: 52_000 },
  { path: "config/saves", ago: 2 * MINUTE },
  { path: "config/saves/0.msav", ago: 2 * MINUTE, size: 148_000 },
  { path: "config/saves/0-backup.msav", ago: 7 * MINUTE, size: 147_000 },
  { path: "config/logs", ago: 1 * MINUTE },
  {
    path: "config/logs/log-0.txt",
    ago: 1 * MINUTE,
    content: "[I] Server loaded. Type 'help' for help.\n[I] Opened a server on port 6567.\n",
  },
  { path: "config/distributor", ago: 4 * HOUR },
  {
    path: "config/distributor/config.yaml",
    ago: 4 * HOUR,
    content: [
      "# distributor: server identity and moderation",
      `server-name: ${server}`,
      "max-players: 24",
      "language: en",
      "",
      "auto-save:",
      "  enabled: true",
      "  interval: 5m",
      "  slots: 3",
      "",
      "votes:",
      "  skip-wave: 60%",
      "  kick: 70%",
      "",
      "imperium:",
      "  backend: backend:50020",
      "  discord-bridge: true",
      "",
    ].join("\n"),
  },
  { path: "config/settings.bin", ago: 2 * MINUTE, size: 2_400 },
];

const seedMindustry = Effect.fn("FakeShowcase.seedMindustry")(function* (
  volume: Ids.VolumeId,
  server: string,
) {
  const host = yield* FakeHost.FakeHostControl;
  const record = yield* (yield* ReadDb.ReadDb).read(fetchVolume(volume));
  if (record.allocation === null) return;
  const now = Math.floor((yield* Clock.currentTimeMillis) / 1000);
  const owner = { uid: hostUid(1000), gid: hostGid(1000) };
  for (const file of mindustryFiles(server)) {
    const path = `${record.allocation.directory}/${file.path}`;
    if (file.content === undefined && file.size === undefined && file.bytes === undefined) {
      yield* host.addDirectory(path);
    } else {
      const bytes =
        file.bytes ??
        (file.content === undefined
          ? new Uint8Array(file.size ?? 0)
          : new TextEncoder().encode(file.content));
      yield* host.addFile(path, bytes, owner);
    }
    yield* host.setModifiedAt(path, now - file.ago);
  }
});

/** FNV-1a: a stable 32-bit hash of `text`, so sizes and digests stay the same between runs. */
const fnv = (text: string) => {
  let hash = 0x81_1c_9d_c5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01_00_01_93) >>> 0;
  }
  return hash;
};

/** A stable number in [0, 1) for `text`. */
const unit01 = (text: string) => fnv(text) / 0x1_00_00_00_00;

/** 64 hex digits derived from `text`, shaped like a sha256 digest. */
const hex64 = (text: string) =>
  Array.from({ length: 8 }, (_, i) => fnv(`${i}:${text}`).toString(16).padStart(8, "0")).join("");

/** How full a volume looks: between a fifth and two thirds of its cap. */
const usageOf = (name: string, capBytes: number) => ({
  bytesUsed: Math.round(capBytes * (0.2 + 0.45 * unit01(name))),
  inodesUsed: Math.round(400 + 9000 * unit01(`${name}/inodes`)),
});

/** What the fake registry answers for `ref`: digests that look real, not counters. */
export const imageOf = (ref: string) => {
  const repository = ref.replace(/[:@].*$/u, "");
  return {
    id: `sha256:${hex64(`id:${ref}`)}`,
    repoDigests: [`${repository}@sha256:${hex64(`digest:${ref}`)}`],
  };
};

/** Volumes whose backups look their real size; the rest stay tiny so the node's disk stays free. */
const padded = new Set<string>();

/**
 * How big a backup of what `sources` mount looks, or `undefined` to leave it as it is. Only the
 * volume the video films is padded: the backup store copies archives whole, so padding every
 * volume would fill the node's data directory.
 */
export const backupBytes = (sources: ReadonlyArray<string>) => {
  const volume = [...padded].find((id) => sources.some((source) => source.includes(id)));
  return volume === undefined
    ? undefined
    : Math.round((128 + 24 * unit01(`${volume}/${sources.join()}`)) * 1024 * 1024);
};

const unitContainer = Effect.fn("FakeShowcase.unitContainer")(function* (unit: Ids.UnitId) {
  const containers = yield* (yield* Engine).listContainers();
  return containers.find((container) => container.labels[Label.unit] === unit);
});

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/** How far back the showcase's history starts. */
const HISTORY_DAYS = 132;

/**
 * A wall clock that starts `HISTORY_DAYS` in the past so the seed can write months of history,
 * then catches up as the seed `travel`s. It only ever moves forward, so nothing sees time reverse;
 * sleeps and monotonic time stay real.
 */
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
  /** Moves the clock to `ago` milliseconds before the real now, if that is later than it is. */
  const travel = (ago: number) =>
    Effect.sync(() => {
      offsetMs = Math.min(offsetMs, Math.max(0, ago));
    });
  return { clock, travel };
};

export type Travel = (ago: number) => Effect.Effect<void>;

/** What creating `server` asks for; `ids` names the servers made before it in its project. */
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
  mounts: (server.volumes ?? []).map((volume) => ({
    create: { name: volume.name, capBytes: Math.round(volume.gib * GiB) },
    target: volume.target,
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

interface Made {
  readonly project: Ids.ProjectId;
  readonly units: Map<string, Ids.UnitId>;
}

/**
 * Fills `org` with xpdustry's projects over months of made-up history, ending at the real now.
 * `signIn` mints a fresh admin principal, since a session made months ago has long expired.
 */
export const seed = Effect.fn("FakeShowcase.seed")(function* (
  signIn: Effect.Effect<PrincipalLoader.Principal, InvalidCredentials | CommitFailure>,
  org: Ids.OrgId,
  travel: Travel,
  accessLog: string,
) {
  const at = Effect.fn("FakeShowcase.at")(function* (ago: number) {
    yield* travel(ago);
    return yield* Effect.orDie(signIn);
  });
  let admin = yield* at((HISTORY_DAYS - 1) * DAY_MS);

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

  const users = yield* Users;
  const memberships = yield* Memberships;
  const projects = yield* Projects;
  const unitChanges = yield* UnitChanges;
  const units = yield* Units;
  const mods = yield* Mods;
  const volumes = yield* Volumes;
  const runner = yield* OperationRunner;
  const backups = yield* Backups;
  const host = yield* FakeHost.FakeHostControl;
  const made = new Map<string, Made>();

  const join = Effect.fn("FakeShowcase.join")(function* (person: (typeof PEOPLE)[number]) {
    admin = yield* at(person.daysAgo * DAY_MS);
    const account = yield* users.create(admin, {
      username: person.username,
      password: Redacted.make("showcase-password"),
    });
    const project = person.project === null ? undefined : made.get(person.project)?.project;
    yield* memberships.grant(admin, {
      person: account.id,
      scope: project === undefined ? `org:${org}` : `project:${project}`,
      role: person.role,
    });
  });

  /** Claims `hostnames` on the unit's HTTP port, with DNS through the Cloudflare integration. */
  const claim = Effect.fn("FakeShowcase.claim")(function* (
    unit: Ids.UnitId,
    hostnames: ReadonlyArray<string>,
  ) {
    const port = (yield* units.ports(admin, unit)).value.find((candidate) => candidate.http);
    if (port === undefined) return;
    for (const hostname of hostnames) {
      yield* domains.claim(admin, unit, {
        portId: port.id,
        hostname,
        dnsIntegrationId: cloudflare.id,
        provisionDns: true,
      });
    }
  });

  /** Fills a new volume as its server would have, and puts it on the nightly policy. */
  const settle = Effect.fn("FakeShowcase.settle")(function* (
    project: Project,
    volume: VolumeRecord,
  ) {
    if (project.name === "mindustry") {
      const game = project.servers.find((server) =>
        server.volumes?.some((mount) => mount.target === "/data" && mount.name === volume.name),
      );
      if (game !== undefined) {
        yield* seedMindustry(volume.id, game.name);
        if (game.name === "survival") padded.add(volume.id);
      }
    }
    const record = yield* (yield* ReadDb.ReadDb).read(fetchVolume(volume.id));
    if (record.allocation !== null) {
      yield* host.setUsage(record.allocation.directory, usageOf(volume.name, volume.capBytes));
    }
    yield* volumes.setBackupPolicy(admin, volume.id, {
      backupPolicyId: policy.id,
      revision: volume.revision,
    });
  });

  const build = Effect.fn("FakeShowcase.build")(function* (spec: Project) {
    admin = yield* at((PROJECT_DAYS[spec.name] ?? 1) * DAY_MS);
    const project = yield* projects.create(admin, org, { name: spec.name });
    const ids = new Map<string, Ids.UnitId>();
    for (const server of spec.servers) {
      const change = yield* unitChanges.create(admin, project.id, unitInput(server, ids));
      ids.set(server.name, change.unit.id);
      if (change.operationId !== null) yield* runner.awaitOperation(change.operationId);
      if (spec.name === "mindustry" && server.workingDir === "/data") {
        const { revision } = change.unit;
        const mods = { game: "mindustry", directory: "/data/config/mods" } as const;
        yield* unitChanges.update(admin, change.unit.id, { revision, mods });
      }
      yield* claim(change.unit.id, server.domains ?? []);
    }
    for (const volume of (yield* volumes.list(admin, project.id)).value)
      yield* settle(spec, volume);
    for (const server of spec.name === "mindustry" ? spec.servers : []) {
      const id = ids.get(server.name);
      if (server.workingDir === "/data" && id !== undefined) {
        yield* mods.change(admin, id, { action: "install", repo: TURRETS });
      }
    }
    made.set(spec.name, { project: project.id, units: ids });
  });

  const [early, late] = [
    PEOPLE.filter((p) => p.project === null),
    PEOPLE.filter((p) => p.project !== null),
  ];
  for (const person of early) yield* join(person);
  for (const spec of PROJECTS) yield* build(spec);
  for (const person of late) yield* join(person);

  // The last few nights, then the restarts of the last days, in the order they happened.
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
    admin = yield* at(event.hours * HOUR_MS);
    if (event.kind === "restart") {
      const unit = made.get(event.project)?.units.get(event.server);
      if (unit !== undefined) yield* Effect.ignore(reconciler.restart(admin, unit));
      continue;
    }
    for (const { project } of made.values()) {
      for (const volume of (yield* volumes.list(admin, project)).value) {
        yield* Effect.ignore(Effect.flatMap(backups.scheduled(volume.id), runner.awaitOperation));
      }
    }
  }
  yield* travel(0);

  yield* FakeAccessLog.write(
    accessLog,
    PROJECTS.flatMap((project) =>
      project.servers.flatMap((server) => {
        const unit = made.get(project.name)?.units.get(server.name);
        return unit === undefined || server.domains === undefined
          ? []
          : [{ unit, hostnames: server.domains }];
      }),
    ),
  );

  const consoles = [...made.values()].flatMap(({ units: ids }) =>
    [...ids.entries()].flatMap(([name, unit]) => {
      const server = PROJECTS.flatMap((project) => project.servers).find((s) => s.name === name);
      return server?.logs === undefined || server.stopped === true ? [] : [{ unit, server }];
    }),
  );
  yield* liven(consoles);
});

const ANSI = {
  info: "\u001b[34m[I]\u001b[0m",
  warn: "\u001b[33m[W]\u001b[0m",
  err: "\u001b[31m[E]\u001b[0m",
};
const green = (text: string) => `\u001b[32m${text}\u001b[0m`;

const AMBIENT: ReadonlyArray<(player: string, n: number) => string> = [
  (player, n) =>
    `${ANSI.info} ${green(player)} has connected. [${(n * 7919 + 4513).toString(16).slice(-4)}]`,
  (player) => `${ANSI.info} ${green(player)} has disconnected.`,
  (player) => `${ANSI.info} [chat] ${green(player)}: anyone got thorium?`,
  (player) => `${ANSI.info} [chat] ${green(player)}: gg`,
  (player) => `${ANSI.info} [chat] ${green(player)}: building plastanium on the left`,
  (_, n) => `${ANSI.info} Wave ${31 + n} has started.`,
  () => `${ANSI.info} Autosaved to slot 0.`,
  (player) => `${ANSI.info} [imperium] ${green(player)} earned the achievement "Defender".`,
];

const reply = (command: string): ReadonlyArray<string> => {
  const [verb = "", ...rest] = command.trim().split(/\s+/u);
  switch (verb) {
    case "say":
      return [`${ANSI.info} [Server]: ${rest.join(" ")}`];
    case "status":
      return [
        `${ANSI.info} Status: playing on map Frozen Forest / Wave 34`,
        `${ANSI.info} 4 players online.`,
      ];
    case "save":
      return [`${ANSI.info} Saved to slot ${rest[0] ?? "0"}.`];
    case "":
      return [];
    default:
      return [`${ANSI.err} Command not found. Type 'help' for help.`];
  }
};

/**
 * Keeps the game servers talking: their start-up log, then a line every few seconds from one of
 * them, and an answer to whatever is typed into a console.
 */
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
  // Every other line comes from the server the video films, the rest from the others in turn.
  const ambient = Effect.gen(function* () {
    tick += 1;
    const game =
      tick % 2 === 0 && filmed !== undefined ? filmed : games[(tick >> 1) % games.length];
    if (game === undefined) return;
    const n = (said.get(game.unit) ?? 0) + 1;
    said.set(game.unit, n);
    // Walk every line once per round, each server from its own start, so none repeats in a row.
    // A stride of 3 visits them all while it shares no factor with the number of lines.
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

/**
 * Answers every DNS question with the fake node's own documentation addresses, so the showcase's
 * real hostnames never reach a real resolver and their real records never reach a screenshot.
 */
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
