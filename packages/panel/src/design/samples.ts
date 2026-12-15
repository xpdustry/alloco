import type { Schemas } from "../api/client.ts";
import type { Look } from "../projects/look.ts";

type Unit = Schemas["Unit"];
export interface Sample {
  readonly unit: Unit;
  readonly cpu: number;
  readonly memory: number;
}

export interface Project {
  readonly id: string;
  readonly name: string;
  readonly look: Look;
  readonly servers: readonly Sample[];
}

const server = (
  projectId: string,
  name: string,
  image: string,
  cpu: number,
  memory: number,
  state: Unit["observedState"] = "running",
  cause: string | null = null,
): Sample => ({
  cpu,
  memory,
  unit: {
    id: `unt_${projectId}_${name}`,
    projectId,
    name,
    kind: image === "mindustry" ? "game" : "app",
    observedState: state,
    wantedState: state === "stopped" && cause === null ? "stopped" : "running",
    recipeId: null,
    bridgeIp: "192.0.2.1",
    limits: { cpuMillis: 2000, memoryMiB: 4096, pidsLimit: 512 },
    runtime: {
      cause,
      runId: null,
      observedAt: null,
      startedAt: state === "running" ? new Date(Date.now() - 9 * 86_400_000).toISOString() : null,
      ready: false,
      readyAt: null,
      readinessProbe: null,
    },
    setup: null,
    startsAfter: [],
    revision: 1,
    createdAt: "2026-01-01T00:00:00Z",
    config: {
      pinnedRecipeRevisionId: null,
      mounts: [],
      pendingRestart: false,
      pendingRestartReasons: [],
      restartNotes: [],
      process: {
        image,
        buildId: null,
        imageDigest: "sha256:" + "0".repeat(64),
        user: null,
        runsAs: { uid: 1000, gid: 1000 },
        entrypoint: null,
        cmd: null,
        workingDir: null,
        console: image === "mindustry",
        stopGraceSeconds: null,
        tmpfs: [],
        capAdd: [],
        shmSizeBytes: null,
        readiness: { type: "running" },
      },
    },
  },
});

export const mindustry: Project = {
  id: "prj_d",
  name: "mindustry",
  look: { icon: "gamepad", color: "yellow" },
  servers: [
    server("prj_d", "attack", "mindustry", 13, 35),
    server("prj_d", "backend", "worker", 6, 14),
    server("prj_d", "database", "postgres", 9, 27),
    server("prj_d", "hub", "mindustry", 9, 44),
    server("prj_d", "pvp", "mindustry", 38, 58),
    server("prj_d", "sandbox", "mindustry", 16, 33),
    server("prj_d", "survival", "mindustry", 24, 82),
    server("prj_d", "testing", "mindustry", 0, 0, "stopped"),
    server("prj_d", "testing-be", "worker", 0, 0, "stopped"),
    server("prj_d", "tower", "mindustry", 9, 39),
    server("prj_d", "xpdustry-event-proxy-1", "worker", 3, 17),
  ],
};

export const projects: readonly Project[] = [
  { id: "prj_a", name: "auth", look: { icon: "key", color: "purple" }, servers: [] },
  {
    id: "prj_b",
    name: "cloud",
    look: { icon: "cloud", color: "teal" },
    servers: [
      server("prj_b", "nextcloud", "nextcloud", 6, 41),
      server("prj_b", "mariadb", "mariadb", 17, 96),
      server("prj_b", "valkey", "valkey", 2, 4),
      server("prj_b", "cron", "worker", 0, 0, "starting"),
    ],
  },
  {
    id: "prj_e",
    name: "extra",
    look: { icon: "layers", color: "rose" },
    servers: [server("prj_e", "worker", "worker", 17, 81), server("prj_e", "web", "nginx", 14, 76)],
  },
  {
    id: "prj_f",
    name: "mail",
    look: { icon: "mail", color: "pink" },
    servers: [
      server("prj_f", "smtp", "mail", 12, 42),
      server("prj_f", "imap", "mail", 7, 31),
      server("prj_f", "webmail", "nginx", 3, 24),
    ],
  },
  {
    id: "prj_g",
    name: "maven",
    look: { icon: "package", color: "yellow" },
    servers: [
      server("prj_g", "repository", "web", 27, 30),
      server("prj_g", "mirror", "nginx", 5, 26),
    ],
  },
  mindustry,
  {
    id: "prj_h",
    name: "moderation",
    look: { icon: "shield", color: "blue" },
    servers: [server("prj_h", "bot", "worker", 1, 41)],
  },
  {
    id: "prj_c",
    name: "observability",
    look: { icon: "chart", color: "sky" },
    servers: [
      server("prj_c", "grafana", "grafana", 0, 0, "halted"),
      server("prj_c", "collector", "worker", 0, 0, "stopped", "Process exited"),
      server("prj_c", "prometheus", "prometheus", 19, 34),
      server("prj_c", "metrics-collector-europe-west-production", "worker", 0, 0, null),
    ],
  },
  {
    id: "prj_i",
    name: "storage",
    look: { icon: "server", color: "lime" },
    servers: [server("prj_i", "minio", "minio", 1, 1)],
  },
];
