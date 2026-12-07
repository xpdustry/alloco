/** Built-in app presets for New Server. Containers run with a read-only rootfs, so each preset lists extra writable scratch paths beyond /tmp, /run, and /var/tmp. */
import type { PortDraft } from "./portDraft.ts";

export interface PresetVariable {
  readonly key: string;
  readonly value: string;
  readonly secret: boolean;
  readonly generate?: boolean;
}

export interface AppPreset {
  readonly id: string;
  readonly title: string;
  readonly description: string;
  readonly tone: "database" | "web" | "service";
  readonly name: string;
  readonly image: string;
  readonly ports: ReadonlyArray<PortDraft>;
  readonly dataPath: string;
  readonly dataSizeGiB: number;
  readonly variables: ReadonlyArray<PresetVariable>;
  readonly command?: ReadonlyArray<string>;
  readonly tmpfs?: ReadonlyArray<string>;
  readonly cores: string;
  readonly memoryGiB: string;
}

const privatePort = (container: number): PortDraft => ({
  container: String(container),
  protocol: "tcp",
  exposure: "private",
  host: "",
});

const httpPort = (container: number): PortDraft => ({
  ...privatePort(container),
  exposure: "http",
});

export const APP_PRESETS: ReadonlyArray<AppPreset> = [
  {
    id: "postgres",
    title: "PostgreSQL",
    description: "Relational database",
    tone: "database",
    name: "postgres",
    image: "postgres:18",
    ports: [privatePort(5432)],
    dataPath: "/var/lib/postgresql",
    dataSizeGiB: 10,
    variables: [
      { key: "POSTGRES_USER", value: "postgres", secret: false },
      { key: "POSTGRES_PASSWORD", value: "", secret: true, generate: true },
    ],
    cores: "1",
    memoryGiB: "1",
  },
  {
    id: "valkey",
    title: "Redis / Valkey",
    description: "In-memory key-value store",
    tone: "database",
    name: "valkey",
    image: "valkey/valkey:8-alpine",
    ports: [privatePort(6379)],
    dataPath: "/data",
    dataSizeGiB: 2,
    variables: [],
    command: ["valkey-server", "--save", "60", "1", "--appendonly", "yes"],
    cores: "0.5",
    memoryGiB: "0.5",
  },
  {
    id: "grafana",
    title: "Grafana",
    description: "Dashboards and alerting",
    tone: "web",
    name: "grafana",
    image: "grafana/grafana:12.3.0",
    ports: [httpPort(3000)],
    dataPath: "/var/lib/grafana",
    dataSizeGiB: 2,
    variables: [
      { key: "GF_SECURITY_ADMIN_USER", value: "admin", secret: false },
      { key: "GF_SECURITY_ADMIN_PASSWORD", value: "", secret: true, generate: true },
      // Grafana also logs to /var/log/grafana, which fails on a read-only rootfs.
      { key: "GF_LOG_MODE", value: "console", secret: false },
    ],
    cores: "1",
    memoryGiB: "0.5",
  },
  {
    id: "loki",
    title: "Loki",
    description: "Log aggregation",
    tone: "service",
    name: "loki",
    image: "grafana/loki:3.6.1",
    ports: [httpPort(3100)],
    dataPath: "/loki",
    dataSizeGiB: 10,
    variables: [],
    cores: "1",
    memoryGiB: "1",
  },
  {
    id: "rustfs",
    title: "RustFS",
    description: "S3-compatible object storage",
    tone: "service",
    name: "rustfs",
    image: "rustfs/rustfs:latest",
    ports: [httpPort(9000), httpPort(9001)],
    dataPath: "/data",
    dataSizeGiB: 20,
    variables: [
      { key: "RUSTFS_ACCESS_KEY", value: "rustfsadmin", secret: false },
      { key: "RUSTFS_SECRET_KEY", value: "", secret: true, generate: true },
      { key: "RUSTFS_CONSOLE_ENABLE", value: "true", secret: false },
      // Empty string logs to stdout; default writes under /logs, which fails with EROFS on a read-only rootfs.
      { key: "RUSTFS_OBS_LOG_DIRECTORY", value: "", secret: false },
    ],
    cores: "1",
    memoryGiB: "1",
  },
  {
    id: "nginx",
    title: "Nginx",
    description: "Static site or reverse proxy",
    tone: "web",
    name: "web",
    // Unprivileged nginx listens on 8080 and writes PID/caches to /tmp because containers lack CAP_NET_BIND_SERVICE for port 80.
    image: "nginxinc/nginx-unprivileged:stable-alpine",
    ports: [httpPort(8080)],
    dataPath: "/usr/share/nginx/html",
    dataSizeGiB: 2,
    variables: [],
    cores: "0.5",
    memoryGiB: "0.25",
  },
];

export const presetOf = (id: string) => APP_PRESETS.find((preset) => preset.id === id);

/** 64-character alphabet so random bytes modulo 64 have zero modulo bias. */
const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

export const randomSecret = (length = 24) => {
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  return Array.from(bytes, (byte) => ALPHABET[byte % ALPHABET.length]).join("");
};
