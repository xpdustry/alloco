/**
 * Pauses a container through its cgroup. containerd's own Pause and Resume need containerd to
 * answer, and it never notices a cgroup that someone else thawed.
 */
// oxlint-disable-next-line effecttsgo/node-builtin-import -- synchronous, so an interrupted freeze cannot be written after the thaw that follows it.
import * as NodeFS from "node:fs";

import * as Loops from "@alloco/core/fibers/Loops.ts";
import * as Effect from "effect/Effect";

import * as Cgroups from "../Cgroups.ts";
import { EngineConflict, EngineError } from "../EngineErrors.ts";
import type { ContainerId, Freezer } from "../EngineTypes.ts";

const CHECK_EVERY = "5 millis";
const THAW_WITHIN = "5 seconds";

const cgroupOf = (pid: number) =>
  /^0::(.*)$/mu.exec(NodeFS.readFileSync(`/proc/${pid}/cgroup`, "utf8"))?.[1];

const isGone = (error: unknown) =>
  error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ENODEV");

/** Runs `use` on the cgroup held open, or returns `null` if that run is over. */
const inside = <A>({ cgroup, inode }: Freezer, use: (directory: string) => A): A | null => {
  let directory: number | undefined;
  try {
    directory = NodeFS.openSync(
      `${Cgroups.ROOT}${cgroup}`,
      NodeFS.constants.O_RDONLY | NodeFS.constants.O_DIRECTORY,
    );
    return String(NodeFS.fstatSync(directory, { bigint: true }).ino) === inode
      ? use(`/proc/self/fd/${directory}`)
      : null;
  } catch (error) {
    if (isGone(error)) return null;
    throw error;
  } finally {
    if (directory !== undefined) NodeFS.closeSync(directory);
  }
};

const attempt = <A>(operation: string, run: () => A) =>
  Effect.try({
    try: run,
    catch: (error) =>
      EngineError.make({
        operation,
        detail: `The node cannot pause containers through cgroup v2: ${String(error)}`,
      }),
  });

export const isFrozen = (pid: number) => {
  try {
    const path = `${Cgroups.ROOT}${cgroupOf(pid)}/cgroup.events`;
    return NodeFS.readFileSync(path, "utf8").includes("frozen 1");
  } catch {
    return false;
  }
};

/** The freezer of the run that `pid` belongs to, if its container's spec puts it in `cgroup`. */
export const locate = Effect.fnUntraced(function* (
  operation: string,
  { id, pid, cgroup }: { readonly id: ContainerId; readonly pid: number; readonly cgroup: string },
) {
  const inode = yield* attempt(operation, () => {
    if (cgroupOf(pid) !== cgroup) return null;
    const directory = `${Cgroups.ROOT}${cgroup}`;
    NodeFS.accessSync(`${directory}/cgroup.freeze`, NodeFS.constants.W_OK);
    return String(NodeFS.statSync(directory, { bigint: true }).ino);
  });
  if (inode === null) {
    return yield* EngineConflict.make({
      operation,
      detail: `Process ${pid} is not in the container's cgroup ${cgroup}.`,
    });
  }
  const freezer: Freezer = { id, cgroup, inode };
  return freezer;
});

/** Asks for `frozen` until the kernel confirms it: `false` if the run is over. */
const settle = (operation: string, freezer: Freezer, frozen: boolean) =>
  attempt(operation, () =>
    inside(freezer, (directory) => {
      NodeFS.writeFileSync(`${directory}/cgroup.freeze`, frozen ? "1" : "0");
      return NodeFS.readFileSync(`${directory}/cgroup.events`, "utf8").includes("frozen 1");
    }),
  ).pipe(
    Effect.tap((now) => (now === null || now === frozen ? Effect.void : Effect.sleep(CHECK_EVERY))),
    Loops.repeat({ until: (now) => now === null || now === frozen }),
    Effect.map((now) => now !== null),
  );

export const freeze = Effect.fnUntraced(function* (operation: string, freezer: Freezer) {
  if (yield* settle(operation, freezer, true)) return;
  return yield* EngineConflict.make({ operation, detail: "The container is not running." });
});

/** `false` if the run is over. */
export const thaw = (operation: string, freezer: Freezer) =>
  settle(operation, freezer, false).pipe(
    Effect.timeoutOrElse({
      duration: THAW_WITHIN,
      orElse: () => EngineError.make({ operation, detail: `${freezer.cgroup} is still frozen.` }),
    }),
  );
