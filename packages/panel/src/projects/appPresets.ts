interface PresetVariable {
  readonly key: string;
  readonly value: string;
  readonly generated?: true;
}

export interface AppPreset {
  readonly id: string;
  readonly title: string;
  readonly description: string;
  readonly tone: "web" | "service";
  readonly serverName: string;
  readonly image: string;
  readonly httpPorts: ReadonlyArray<number>;
  readonly dataPath: string;
  readonly dataSizeGiB: number;
  readonly variables: ReadonlyArray<PresetVariable>;
  readonly cores: string;
  readonly memoryGiB: string;
}

export const PRESET_SECRET_LENGTH = 24;

export const APP_PRESETS: ReadonlyArray<AppPreset> = [
  {
    id: "grafana",
    title: "Grafana",
    description: "Dashboards and alerting",
    tone: "web",
    serverName: "grafana",
    image: "grafana/grafana:12.3.0",
    httpPorts: [3000],
    dataPath: "/var/lib/grafana",
    dataSizeGiB: 2,
    variables: [
      { key: "GF_SECURITY_ADMIN_USER", value: "admin" },
      { key: "GF_SECURITY_ADMIN_PASSWORD", value: "", generated: true },
      { key: "GF_LOG_MODE", value: "console" },
    ],
    cores: "1",
    memoryGiB: "0.5",
  },
  {
    id: "loki",
    title: "Loki",
    description: "Log aggregation",
    tone: "service",
    serverName: "loki",
    image: "grafana/loki:3.6.1",
    httpPorts: [3100],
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
    serverName: "rustfs",
    image: "rustfs/rustfs:latest",
    httpPorts: [9000, 9001],
    dataPath: "/data",
    dataSizeGiB: 20,
    variables: [
      { key: "RUSTFS_ACCESS_KEY", value: "rustfsadmin" },
      { key: "RUSTFS_SECRET_KEY", value: "", generated: true },
      { key: "RUSTFS_CONSOLE_ENABLE", value: "true" },
      { key: "RUSTFS_OBS_LOG_DIRECTORY", value: "" },
    ],
    cores: "1",
    memoryGiB: "1",
  },
  {
    id: "nginx",
    title: "Nginx",
    description: "Static site or reverse proxy",
    tone: "web",
    serverName: "web",
    image: "nginxinc/nginx-unprivileged:stable-alpine",
    httpPorts: [8080],
    dataPath: "/usr/share/nginx/html",
    dataSizeGiB: 2,
    variables: [],
    cores: "0.5",
    memoryGiB: "0.25",
  },
];

export const generatedSecretCount = ({ variables }: AppPreset) =>
  variables.filter(({ generated }) => generated === true).length;
