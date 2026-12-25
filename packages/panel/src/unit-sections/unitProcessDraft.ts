import { Bytes, Capabilities, Catalog, Ownership } from "@alloco/contract";
import * as Equal from "effect/Equal";
import * as Schema from "effect/Schema";

type UnitProcess = Catalog.UnitProcess;
type Readiness = Catalog.UnitReadiness;

export const CAPABILITY_WORDS: Readonly<Record<Catalog.UnitCapability, string>> = {
  CHOWN: "Change file owners",
  SETUID: "Switch to another user",
  SETGID: "Switch to another group",
  DAC_OVERRIDE: "Bypass file permissions",
  FOWNER: "Act as any file's owner",
  NET_BIND_SERVICE: "Bind ports below 1024",
};

/** What a process runs with beside its image and command. */
const RunDraft = Schema.Struct({
  entrypoint: Schema.String,
  workingDir: Schema.String,
  user: Schema.String,
  scratchPaths: Schema.Array(Schema.String),
  shmMiB: Schema.String,
  capAdd: Schema.Array(Catalog.UnitCapability),
  console: Schema.Boolean,
});
export type RunDraft = typeof RunDraft.Type;

export const ProcessDraft = Schema.Struct({
  image: Schema.String,
  command: Schema.String,
  ...RunDraft.fields,
  stopGrace: Schema.String,
  readiness: Schema.Literals(["running", "tcp", "http", "docker", "console"]),
  readinessPort: Schema.String,
  readinessPath: Schema.String,
  readinessStatus: Schema.String,
  readinessLine: Schema.String,
  readinessTimeout: Schema.String,
});
export type ProcessDraft = typeof ProcessDraft.Type;

export const scratchPathsOf = (paths: ReadonlyArray<string>) => [
  ...new Set(paths.map((path) => path.trim()).filter((path) => path !== "")),
];

export const scratchProblems = (paths: ReadonlyArray<string>) =>
  paths.map((path) =>
    path.trim() === "" || path.trim().startsWith("/") ? null : "A scratch path must start with /.",
  );

const DEFAULT_PROCESS = "image default user";

/** What the fold over the advanced process settings says of them. */
export const processSummary = (draft: RunDraft) =>
  [
    draft.user.trim() === "" ? DEFAULT_PROCESS : `UID ${draft.user.trim()}`,
    draft.entrypoint.trim() === "" ? "" : "entrypoint",
    draft.workingDir.trim(),
    scratchPathsOf(draft.scratchPaths).length === 0 ? "" : "scratch paths",
    draft.shmMiB.trim() === "" ? "" : `${draft.shmMiB.trim()} MiB shm`,
    Capabilities.UNIT_CAPABILITIES.filter((each) => draft.capAdd.includes(each)).join(" "),
    draft.console ? "console" : "",
  ]
    .filter((part) => part !== "")
    .join(", ");

export const advancedSummary = (draft: ProcessDraft) =>
  [
    processSummary(draft),
    draft.stopGrace.trim() === "" ? "" : `${draft.stopGrace.trim()} s to stop`,
    draft.readiness === "running" ? "" : `${draft.readiness} check`,
  ]
    .filter((part) => part !== "")
    .join(", ");

/** Settings that differ from the defaults start in view. */
export const isCustomized = (draft: ProcessDraft) => advancedSummary(draft) !== DEFAULT_PROCESS;

export const PROCESS_WORDS: { readonly [Field in keyof ProcessDraft]: string } = {
  image: "image",
  command: "command",
  entrypoint: "entrypoint",
  workingDir: "working directory",
  user: "user",
  scratchPaths: "scratch paths",
  shmMiB: "shared memory",
  stopGrace: "stop timeout",
  console: "console",
  capAdd: "capabilities",
  readiness: "readiness check",
  readinessPort: "readiness port",
  readinessPath: "readiness path",
  readinessStatus: "expected status",
  readinessLine: "ready line",
  readinessTimeout: "readiness timeout",
};

const linesOf = (text: string) => {
  const kept = text.replace(/\n+$/u, "");
  return kept === "" ? [] : kept.split("\n");
};

export const wholeIn = (text: string, min: number, max: number) => {
  if (!/^\d+$/u.test(text.trim())) return null;
  const amount = Number(text);
  return amount >= min && amount <= max ? amount : null;
};

const idIn = (text: string) => (/^\d+$/u.test(text) ? Number(text) : -1);

export const userIn = (text: string) => {
  const [uid = "", gid, ...rest] = text.trim().split(":");
  const user = { uid: idIn(uid), gid: idIn(gid ?? uid) };
  return rest.length === 0 &&
    Ownership.isContainerUid(user.uid) &&
    Ownership.isContainerGid(user.gid)
    ? { uid: user.uid, gid: user.gid }
    : null;
};

const userText = (user: UnitProcess["user"]) => {
  if (user === null) return "";
  const [uid, gid] = [String(user.uid), String(user.gid)];
  return uid === gid ? uid : `${uid}:${gid}`;
};

const amountText = (amount: number | null | undefined) =>
  amount === null || amount === undefined ? "" : String(Number(amount.toFixed(3)));

export const processDraftOf = (process: UnitProcess): ProcessDraft => {
  const check = process.readiness;
  return {
    image: process.image,
    command: (process.cmd ?? []).join("\n"),
    entrypoint: (process.entrypoint ?? []).join("\n"),
    workingDir: process.workingDir ?? "",
    user: userText(process.user),
    scratchPaths: process.tmpfs.map(({ path }) => path),
    shmMiB: amountText(process.shmSizeBytes === null ? null : process.shmSizeBytes / Bytes.MiB),
    stopGrace: amountText(process.stopGraceSeconds),
    console: process.console,
    capAdd: Capabilities.UNIT_CAPABILITIES.filter((capability) =>
      process.capAdd.includes(capability),
    ),
    readiness: check.type,
    readinessPort: "port" in check ? String(check.port) : "",
    readinessPath: check.type === "http" ? check.path : "/",
    readinessStatus: check.type === "http" ? amountText(check.expectedStatus) : "",
    readinessLine: check.type === "console" ? check.doneLine : "",
    readinessTimeout: check.type === "running" ? "" : amountText(check.timeoutSeconds),
  };
};

const isImage = Schema.is(Schema.String.check(Schema.isPattern(/^[^\s\0]{1,4096}$/u)));

const optional = (text: string, problem: string | null) => (text.trim() === "" ? null : problem);

export const processProblems = (draft: ProcessDraft, read: ProcessDraft, memoryMiB: number) => {
  const { timeoutSeconds } = Catalog.READINESS_BOUNDS;
  const shm = wholeIn(draft.shmMiB, 1, memoryMiB);
  const probes = draft.readiness === "tcp" || draft.readiness === "http";
  const only = (field: keyof ProcessDraft, problem: string | null) =>
    draft[field] === read[field] ? null : problem;
  return {
    image: only(
      "image",
      isImage(draft.image.trim())
        ? null
        : "Enter an image without spaces, such as ghcr.io/acme/web:2.",
    ),
    user: only(
      "user",
      optional(
        draft.user,
        userIn(draft.user) === null ? "Enter a whole UID (0 or higher), or UID:GID." : null,
      ),
    ),
    workingDir: only(
      "workingDir",
      optional(
        draft.workingDir,
        draft.workingDir.trim().startsWith("/") ? null : "Start the path with /.",
      ),
    ),
    scratchPaths: scratchProblems(draft.scratchPaths).find((problem) => problem !== null) ?? null,
    shmMiB: only(
      "shmMiB",
      optional(
        draft.shmMiB,
        shm === null ? `Enter whole MiB, up to the memory limit of ${memoryMiB} MiB.` : null,
      ),
    ),
    stopGrace: optional(
      draft.stopGrace,
      wholeIn(draft.stopGrace, 1, 600) === null ? "Enter 1 to 600 seconds." : null,
    ),
    readinessPort:
      probes && wholeIn(draft.readinessPort, 1, 65_535) === null
        ? "Enter a port from 1 to 65535."
        : null,
    readinessPath:
      draft.readiness === "http" && !/^\/[\x21-\x7e]*$/u.test(draft.readinessPath)
        ? "Start the path with / and leave out spaces."
        : null,
    readinessStatus:
      draft.readiness === "http"
        ? optional(
            draft.readinessStatus,
            wholeIn(draft.readinessStatus, 200, 599) === null ? "Enter 200 to 599." : null,
          )
        : null,
    readinessLine:
      draft.readiness === "console" && draft.readinessLine.trim() === ""
        ? "Enter the text the server prints when it is ready."
        : null,
    readinessTimeout:
      draft.readiness === "running"
        ? null
        : optional(
            draft.readinessTimeout,
            wholeIn(draft.readinessTimeout, timeoutSeconds.min, timeoutSeconds.max) === null
              ? `Enter ${timeoutSeconds.min} to ${timeoutSeconds.max} seconds.`
              : null,
          ),
  };
};

const timeoutIn = (text: string) => (text.trim() === "" ? {} : { timeoutSeconds: Number(text) });

const readinessIn = (draft: ProcessDraft, read: Readiness): Readiness => {
  const { readiness: type } = draft;
  const timeout = timeoutIn(draft.readinessTimeout);
  const pacing = {
    ...("intervalSeconds" in read && read.intervalSeconds !== undefined
      ? { intervalSeconds: read.intervalSeconds }
      : {}),
    ...("probeTimeoutSeconds" in read && read.probeTimeoutSeconds !== undefined
      ? { probeTimeoutSeconds: read.probeTimeoutSeconds }
      : {}),
  };
  const port = Number(draft.readinessPort);
  switch (type) {
    case "running":
      return { type };
    case "docker":
      return { type, ...timeout };
    case "console":
      return { type, doneLine: draft.readinessLine, ...timeout };
    case "tcp":
      return { type, port, ...pacing, ...timeout };
    case "http":
      return {
        type,
        port,
        path: draft.readinessPath,
        ...(draft.readinessStatus.trim() === ""
          ? {}
          : { expectedStatus: Number(draft.readinessStatus) }),
        ...pacing,
        ...timeout,
      };
  }
};

const linesOrDefault = (text: string) => {
  const lines = linesOf(text);
  return lines.length === 0 ? null : lines;
};

export const processPatchOf = (draft: ProcessDraft, process: UnitProcess): Catalog.ProcessPatch => {
  const read = processDraftOf(process);
  const changed = (...fields: ReadonlyArray<keyof ProcessDraft>) =>
    fields.some((field) => !Equal.equals(draft[field], read[field]));
  const known = new Map(process.tmpfs.map((entry) => [entry.path, entry]));
  const workingDir = draft.workingDir.trim();
  const image = draft.image.trim();
  return {
    ...(image === process.image ? {} : { image }),
    ...(changed("command") ? { cmd: linesOrDefault(draft.command) } : {}),
    ...(changed("entrypoint") ? { entrypoint: linesOrDefault(draft.entrypoint) } : {}),
    ...(changed("workingDir") ? { workingDir: workingDir === "" ? null : workingDir } : {}),
    ...(changed("user") ? { user: userIn(draft.user) } : {}),
    ...(changed("scratchPaths")
      ? {
          tmpfs: scratchPathsOf(draft.scratchPaths).map((path) => known.get(path) ?? { path }),
        }
      : {}),
    ...(changed("shmMiB")
      ? { shmSizeBytes: draft.shmMiB.trim() === "" ? null : Number(draft.shmMiB) * Bytes.MiB }
      : {}),
    ...(changed("stopGrace")
      ? { stopGraceSeconds: draft.stopGrace.trim() === "" ? null : Number(draft.stopGrace) }
      : {}),
    ...(changed("console") ? { console: draft.console } : {}),
    ...(changed("capAdd")
      ? {
          capAdd: Capabilities.UNIT_CAPABILITIES.filter((capability) =>
            draft.capAdd.includes(capability),
          ),
        }
      : {}),
    ...(changed(
      "readiness",
      "readinessPort",
      "readinessPath",
      "readinessStatus",
      "readinessLine",
      "readinessTimeout",
    )
      ? { readiness: readinessIn(draft, process.readiness) }
      : {}),
  };
};
