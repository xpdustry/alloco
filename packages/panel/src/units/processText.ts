import { Bytes, Capabilities } from "@alloco/contract/pure";

import type { Schemas } from "../api/client.ts";
import { same } from "../api/seen.ts";
import { filled, firstOf, rowProblems } from "../ui/valueRows.ts";

export type Capability = Schemas["UnitCapability"];

/** What each capability a process may add back lets root do. */
export const CAPABILITIES = {
  CHOWN: "Change file owners",
  SETUID: "Switch to another user",
  SETGID: "Switch to another group",
  DAC_OVERRIDE: "Bypass file permissions",
  FOWNER: "Act as any file's owner",
  NET_BIND_SERVICE: "Bind ports below 1024",
} as const satisfies Readonly<Record<Capability, string>>;

export const isCapability = (value: unknown): value is Capability =>
  typeof value === "string" && Object.hasOwn(CAPABILITIES, value);

/** The node's order, so every list of capabilities reads the same. */
export const CAPABILITY_ORDER: ReadonlyArray<Capability> = Capabilities.UNIT_CAPABILITIES;

export const capabilitiesIn = (picked: ReadonlyArray<Capability>) =>
  CAPABILITY_ORDER.filter((capability) => picked.includes(capability));

/** A process's settings past its image and command, as typed. */
export interface ProcessText {
  readonly user: string;
  readonly entrypoint: string;
  readonly workingDir: string;
  /** Scratch (tmpfs) paths, a row each. */
  readonly tmpfs: ReadonlyArray<string>;
  readonly console: boolean;
  readonly capAdd: ReadonlyArray<Capability>;
  /** `/dev/shm` in MiB; blank for its default. */
  readonly shmMiB: string;
}

export const NO_PROCESS_TEXT: ProcessText = {
  user: "",
  entrypoint: "",
  workingDir: "",
  tmpfs: [],
  console: false,
  capAdd: [],
  shmMiB: "",
};

/** Splits arguments by newline so spaces and quotes stay intact; arguments containing newlines survive only if untouched. */
export const argsOf = (text: string) => {
  const kept = text.replace(/\n+$/u, "");
  return kept === "" ? [] : kept.split("\n");
};

const idOf = (text: string) => {
  const id = Number(text);
  return text.trim() !== "" && Number.isInteger(id) && id >= 0 ? id : null;
};

/** `1000` runs as 1000:1000, `1000:100` as UID 1000 in group 100; blank as the image's user. */
export const userIn = (text: string): NonNullable<Schemas["UnitProcess"]["user"]> | null => {
  const [uid, gid, ...rest] = text.split(":");
  const parsedUid = idOf(uid ?? "");
  const parsedGid = gid === undefined ? parsedUid : idOf(gid);
  return parsedUid === null || parsedGid === null || rest.length > 0
    ? null
    : { uid: parsedUid, gid: parsedGid };
};

const userText = (user: Schemas["UnitProcess"]["user"]) =>
  user === null ? "" : user.uid === user.gid ? String(user.uid) : `${user.uid}:${user.gid}`;

/** The `/dev/shm` typed as whole MiB, in bytes; `null` when blank or not whole MiB. */
export const shmBytesIn = (text: string) => {
  const mib = Number(text);
  return text.trim() === "" || !Number.isInteger(mib) || mib < 1 ? null : mib * Bytes.MiB;
};

const isAbsolute = (path: string) => path.startsWith("/");

/** Why each scratch path cannot be used, in its place. */
export const scratchProblems = (rows: ReadonlyArray<string>) =>
  rowProblems(rows, (path) => (isAbsolute(path) ? null : "A scratch path must start with /."));

/** What keeps the typed settings from being read, whatever the server's limits. */
export const processTextProblem = (text: ProcessText): string | null => {
  if (text.user.trim() !== "" && userIn(text.user) === null) {
    return "Run as a whole UID (0 or higher), or UID:GID.";
  }
  const workingDir = text.workingDir.trim();
  if (workingDir !== "" && !isAbsolute(workingDir)) return "Working directory must start with /.";
  const scratch = firstOf(scratchProblems(text.tmpfs));
  if (scratch !== null) return scratch;
  return text.shmMiB.trim() !== "" && shmBytesIn(text.shmMiB) === null
    ? "Shared memory must be a whole number of MiB, 1 or more."
    : null;
};

/** Why a `/dev/shm` of `bytes` does not fit a server limited to `memoryMiB`. */
export const shmProblem = (bytes: number | null | undefined, memoryMiB: number) =>
  bytes !== null && bytes !== undefined && bytes > memoryMiB * Bytes.MiB
    ? `Shared memory (/dev/shm) can be at most the memory limit, ${memoryMiB} MiB.`
    : null;

/** Whether the process starts as root, the only way an added capability takes effect. */
export const startsAsRoot = (text: Pick<ProcessText, "user">) => userIn(text.user)?.uid === 0;

/** The settings a new process names: what is left blank stays the image's own. */
export const processFieldsOf = (text: ProcessText) => {
  const user = userIn(text.user);
  const entrypoint = argsOf(text.entrypoint);
  const workingDir = text.workingDir.trim();
  const tmpfs = filled(text.tmpfs);
  const shmSizeBytes = shmBytesIn(text.shmMiB);
  return {
    ...(user === null ? {} : { user }),
    ...(entrypoint.length === 0 ? {} : { entrypoint }),
    ...(workingDir === "" ? {} : { workingDir }),
    ...(text.console ? { console: true } : {}),
    ...(tmpfs.length === 0 ? {} : { tmpfs: tmpfs.map((path) => ({ path })) }),
    ...(text.capAdd.length === 0 ? {} : { capAdd: capabilitiesIn(text.capAdd) }),
    ...(shmSizeBytes === null ? {} : { shmSizeBytes }),
  } satisfies Partial<Schemas["ProcessInput"]>;
};

/** A saved process, as its edit dialog shows it. */
export interface ProcessDraft extends ProcessText {
  readonly image: string;
  readonly command: string;
}

const listText = (values: ReadonlyArray<string> | null) => (values ?? []).join("\n");

const shmText = (bytes: number | null) =>
  bytes === null ? "" : String(Number((bytes / Bytes.MiB).toFixed(3)));

export const processDraftOf = (process: Schemas["UnitProcess"]): ProcessDraft => ({
  image: process.image,
  command: listText(process.cmd),
  user: userText(process.user),
  entrypoint: listText(process.entrypoint),
  workingDir: process.workingDir ?? "",
  tmpfs: process.tmpfs.map((entry) => entry.path),
  console: process.console,
  capAdd: capabilitiesIn(process.capAdd),
  shmMiB: shmText(process.shmSizeBytes),
});

const sameCapabilities = (a: ReadonlyArray<Capability>, b: ReadonlyArray<Capability>) =>
  capabilitiesIn(a).join() === capabilitiesIn(b).join();

/** Keeps a list as read unless its text changed; an emptied one falls back to the image's. */
const argsIn = (read: Schemas["UnitProcess"]["cmd"], typed: string) => {
  if (typed === listText(read)) return read;
  const args = argsOf(typed);
  return args.length === 0 ? null : args;
};

/** Keeps each scratch path's size and mode; a new one takes the defaults. */
const tmpfsIn = (read: Schemas["UnitProcess"]["tmpfs"], typed: ReadonlyArray<string>) => {
  const known = new Map(read.map((entry) => [entry.path, entry] as const));
  return [...new Set(filled(typed))].map((path) => known.get(path) ?? { path });
};

/**
 * The process an edit sends: `process` as read, with only what was typed differently replaced,
 * so values the dialog cannot show exactly (a list holding a newline, a size that is no whole
 * MiB) survive untouched.
 */
export const processInput = (
  process: Schemas["UnitProcess"],
  draft: ProcessDraft,
): Schemas["ProcessInput"] => {
  const read = processDraftOf(process);
  const image = draft.image.trim();
  const workingDir = draft.workingDir.trim();
  return {
    ...process,
    ...(image === process.image ? {} : { image, buildId: null }),
    cmd: argsIn(process.cmd, draft.command),
    entrypoint: argsIn(process.entrypoint, draft.entrypoint),
    user: draft.user === read.user ? process.user : userIn(draft.user),
    workingDir:
      draft.workingDir === read.workingDir
        ? process.workingDir
        : workingDir === ""
          ? null
          : workingDir,
    tmpfs: same(draft.tmpfs, read.tmpfs) ? process.tmpfs : tmpfsIn(process.tmpfs, draft.tmpfs),
    console: draft.console,
    capAdd: sameCapabilities(draft.capAdd, process.capAdd)
      ? process.capAdd
      : capabilitiesIn(draft.capAdd),
    shmSizeBytes: draft.shmMiB === read.shmMiB ? process.shmSizeBytes : shmBytesIn(draft.shmMiB),
  };
};

/**
 * What keeps an edit from being sent: only what was typed differently is read as text, so a
 * value the dialog cannot show exactly is checked as it is kept.
 */
export const processEditProblem = (
  process: Schemas["UnitProcess"],
  draft: ProcessDraft,
  memoryMiB: number,
): string | null => {
  const read = processDraftOf(process);
  const typed = (key: "user" | "workingDir" | "shmMiB") =>
    draft[key] === read[key] ? "" : draft[key];
  return (
    processTextProblem({
      ...draft,
      user: typed("user"),
      workingDir: typed("workingDir"),
      tmpfs: same(draft.tmpfs, read.tmpfs) ? [] : draft.tmpfs,
      shmMiB: typed("shmMiB"),
    }) ?? shmProblem(processInput(process, draft).shmSizeBytes, memoryMiB)
  );
};
