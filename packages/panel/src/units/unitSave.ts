import type { Schemas } from "../api/client.ts";
import { isStale } from "../api/problem.ts";
import { same } from "../api/seen.ts";

type Unit = Schemas["Unit"];
/** The panel always sends a whole process, which the server merges like any other patch. */
export type Edit = Omit<Schemas["UnitUpdate"], "revision" | "process"> & {
  readonly process?: Schemas["ProcessInput"];
};

export type Outcome =
  | { readonly kind: "saved" }
  | { readonly kind: "stale" }
  | { readonly kind: "refused"; readonly error: unknown }
  | { readonly kind: "restarted" }
  | { readonly kind: "restart-failed"; readonly error: unknown };

const operationIdOf = (saved: unknown): string | null =>
  typeof saved === "object" &&
  saved !== null &&
  "operationId" in saved &&
  typeof saved.operationId === "string"
    ? saved.operationId
    : null;

export const saveThenRestart = async (
  save: () => Promise<unknown>,
  restart: (() => Promise<unknown>) | null,
  waitForOperation?: (operationId: string) => Promise<void>,
): Promise<Outcome> => {
  let saved: unknown;
  try {
    saved = await save();
  } catch (error) {
    return isStale(error) ? { kind: "stale" } : { kind: "refused", error };
  }
  const operationId = operationIdOf(saved);
  if (operationId !== null && waitForOperation !== undefined) {
    try {
      await waitForOperation(operationId);
    } catch (error) {
      return isStale(error) ? { kind: "stale" } : { kind: "refused", error };
    }
  }
  if (restart === null) return { kind: "saved" };
  try {
    await restart();
    return { kind: "restarted" };
  } catch (error) {
    return { kind: "restart-failed", error };
  }
};

export const finished = (outcome: Outcome) =>
  outcome.kind !== "stale" && outcome.kind !== "refused" && outcome.kind !== "restart-failed";

const FIELD_WORDS = {
  name: "name",
  "limits.cpuMillis": "CPU",
  "limits.memoryMiB": "memory",
  "limits.pidsLimit": "processes",
  "process.image": "image",
  "process.buildId": "image",
  "process.cmd": "command",
  "process.entrypoint": "entrypoint",
  "process.workingDir": "working directory",
  "process.user": "user",
  "process.tmpfs": "scratch paths",
  "process.console": "console",
  "process.capAdd": "capabilities",
  "process.shmSizeBytes": "shared memory",
  mounts: "volumes",
  startsAfter: "start order",
  cpuPins: "pinned cores",
} as const;

type Field = keyof typeof FIELD_WORDS;

/** Rebases a stale edit onto now: preserves fields the user changed from before (reporting fields changed by both in both) and takes now's values for untouched fields. */
export const rebase = (edit: Edit, before: Unit, now: Unit) => {
  const both = new Set<string>();
  const pick = <V>(field: Field, mine: V, base: V, theirs: V): V => {
    if (same(mine, base)) return theirs;
    if (!same(theirs, base) && !same(theirs, mine)) both.add(FIELD_WORDS[field]);
    return mine;
  };
  const was = before.config;
  const is = now.config;
  const take = <V>(field: Field, mine: V | undefined, base: V, theirs: V): V =>
    mine === undefined ? theirs : pick(field, mine, base, theirs);
  const process = (mine: Schemas["ProcessInput"]): Schemas["ProcessInput"] => {
    const base = was?.process ?? null;
    const theirs = is?.process ?? null;
    if (base === null || theirs === null) return mine;
    return {
      ...theirs,
      image: take("process.image", mine.image, base.image, theirs.image),
      buildId: take("process.buildId", mine.buildId, base.buildId, theirs.buildId),
      cmd: take("process.cmd", mine.cmd, base.cmd, theirs.cmd),
      entrypoint: take("process.entrypoint", mine.entrypoint, base.entrypoint, theirs.entrypoint),
      workingDir: take("process.workingDir", mine.workingDir, base.workingDir, theirs.workingDir),
      user: take("process.user", mine.user, base.user, theirs.user),
      tmpfs: take<NonNullable<Schemas["ProcessInput"]["tmpfs"]>>(
        "process.tmpfs",
        mine.tmpfs,
        base.tmpfs,
        theirs.tmpfs,
      ),
      console: take("process.console", mine.console, base.console, theirs.console),
      capAdd: take("process.capAdd", mine.capAdd, base.capAdd, theirs.capAdd),
      shmSizeBytes: take(
        "process.shmSizeBytes",
        mine.shmSizeBytes,
        base.shmSizeBytes,
        theirs.shmSizeBytes,
      ),
    };
  };
  const rebased: Edit = {
    ...(edit.name === undefined ? {} : { name: pick("name", edit.name, before.name, now.name) }),
    ...(edit.limits === undefined
      ? {}
      : {
          limits: {
            cpuMillis: pick(
              "limits.cpuMillis",
              edit.limits.cpuMillis,
              before.limits.cpuMillis,
              now.limits.cpuMillis,
            ),
            memoryMiB: pick(
              "limits.memoryMiB",
              edit.limits.memoryMiB,
              before.limits.memoryMiB,
              now.limits.memoryMiB,
            ),
            pidsLimit: pick(
              "limits.pidsLimit",
              edit.limits.pidsLimit,
              before.limits.pidsLimit,
              now.limits.pidsLimit,
            ),
          },
        }),
    ...(edit.process === undefined ? {} : { process: process(edit.process) }),
    ...(edit.recipeRevisionId === undefined ? {} : { recipeRevisionId: edit.recipeRevisionId }),
    ...(edit.startsAfter === undefined
      ? {}
      : {
          startsAfter: pick("startsAfter", edit.startsAfter, before.startsAfter, now.startsAfter),
        }),
    ...(edit.cpuPins === undefined
      ? {}
      : { cpuPins: pick("cpuPins", edit.cpuPins, before.cpuPins, now.cpuPins) }),
    ...(edit.mounts === undefined || was === null || is === null
      ? edit.mounts === undefined
        ? {}
        : { mounts: edit.mounts }
      : { mounts: mergeMounts(edit.mounts, mountsOf(was.mounts), mountsOf(is.mounts), pick) }),
  };
  return { edit: rebased, both: [...both] };
};

type Mount = Schemas["MountInput"];

/** Three-way merges mount lists by volume ID so concurrent mounts added elsewhere are preserved. */
const mergeMounts = (
  mine: ReadonlyArray<Mount>,
  base: ReadonlyArray<Mount>,
  theirs: ReadonlyArray<Mount>,
  pick: <V>(field: Field, mine: V, base: V, theirs: V) => V,
): Array<Mount> => {
  const byVolume = (mounts: ReadonlyArray<Mount>) =>
    new Map(mounts.map((mount) => [mount.volumeId, mount]));
  const [mineBy, baseBy, theirsBy] = [byVolume(mine), byVolume(base), byVolume(theirs)];
  const volumes = new Set([...theirs, ...mine].map((mount) => mount.volumeId));
  return [...volumes].flatMap((volume) => {
    const kept = pick("mounts", mineBy.get(volume), baseBy.get(volume), theirsBy.get(volume));
    return kept === undefined ? [] : [kept];
  });
};

const mountsOf = (mounts: ReadonlyArray<Schemas["UnitMount"]>): Array<Schemas["MountInput"]> =>
  mounts.map((mount) => ({
    volumeId: mount.volumeId,
    target: mount.target,
    readOnly: mount.readOnly,
  }));

/** Applies a rebased edit onto now for form re-seeding; leaves mounts untouched because mount dialogs build from their own pinned list. */
export const seedOf = (now: Unit, edit: Edit): Unit => ({
  ...now,
  ...(edit.name === undefined ? {} : { name: edit.name }),
  ...(edit.limits === undefined ? {} : { limits: edit.limits }),
  ...(edit.startsAfter === undefined ? {} : { startsAfter: [...edit.startsAfter] }),
  ...(edit.cpuPins === undefined
    ? {}
    : { cpuPins: edit.cpuPins === null ? null : [...edit.cpuPins] }),
  config:
    now.config === null || edit.process === undefined || now.config.process === null
      ? now.config
      : { ...now.config, process: processSeed(now.config.process, edit.process) },
});

/** A scratch path a seed names takes the node's defaults until saved. */
const tmpfsSeed = (entry: Schemas["ProcessTmpfs"]): Schemas["UnitTmpfs"] => ({
  path: entry.path,
  sizeMiB: entry.sizeMiB ?? 64,
  mode: entry.mode ?? "1777",
});

const processSeed = (
  process: Schemas["UnitProcess"],
  edit: Schemas["ProcessInput"],
): Schemas["UnitProcess"] => ({
  ...process,
  ...(edit.image === undefined ? {} : { image: edit.image }),
  ...(edit.buildId === undefined ? {} : { buildId: edit.buildId }),
  ...(edit.cmd === undefined ? {} : { cmd: edit.cmd }),
  ...(edit.entrypoint === undefined ? {} : { entrypoint: edit.entrypoint }),
  ...(edit.workingDir === undefined ? {} : { workingDir: edit.workingDir }),
  ...(edit.user === undefined ? {} : { user: edit.user }),
  ...(edit.tmpfs === undefined ? {} : { tmpfs: edit.tmpfs.map(tmpfsSeed) }),
  ...(edit.console === undefined ? {} : { console: edit.console }),
  ...(edit.capAdd === undefined ? {} : { capAdd: edit.capAdd }),
  ...(edit.shmSizeBytes === undefined ? {} : { shmSizeBytes: edit.shmSizeBytes }),
});
