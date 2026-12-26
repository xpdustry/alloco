/**
 * Health checks for the node's own container and last update (used by Node Health and
 * `alloco recover doctor`). Reads container/update state via `NodeSelf` because the node container
 * is outside the installation's managed `Engine` view.
 */
import type { Catalog } from "@alloco/contract";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";

import * as InstallSettings from "./InstallSettings.ts";

type Check = Omit<Catalog.NodeHealthCheck, "ranAt">;

export interface Problem {
  readonly what: string;
  readonly fix: string;
}

export interface Container {
  readonly id: string;
  readonly name: string;
  readonly restartPolicy: string;
  /** Whether containerd starts it again when it ends. */
  readonly watched: boolean;
}

export interface LastUpdate {
  /** A restart recreates the node with the image it runs; `update` when the record predates it. */
  readonly kind?: "update" | "restart" | undefined;
  readonly stage: "running" | "rolling_back" | "awaiting_previous" | "done" | "rolled_back";
  readonly version: string;
  readonly failure: string | null;
  readonly at: number;
}

interface Shape {
  /** The node's own container, or `None` when running outside an installed container. */
  readonly container: Effect.Effect<Option.Option<Container>, string>;
  /** The host directory with containerd's images and root filesystems. */
  readonly storageDir: Effect.Effect<Option.Option<string>>;
  /** Contents of `update.json`, or `None` before the first update. */
  readonly lastUpdate: Effect.Effect<Option.Option<LastUpdate>, string>;
}

/** Default `NodeSelf` for runs outside an installed container (such as tests). */
export const NodeSelf = Context.Reference<Shape>("alloco/system/NodeSelf", {
  defaultValue: () => ({
    container: Effect.succeedNone,
    storageDir: Effect.succeedNone,
    lastUpdate: Effect.succeedNone,
  }),
});

/** The host's command for this installation, as a shell takes it. */
export const HostCommand = Context.Reference<string>("alloco/system/HostCommand", {
  defaultValue: () => "alloco",
});

/** What keeps containerd from starting a running node again after a crash or a reboot. */
export const restartPolicyProblem = (
  { name, restartPolicy, watched }: Omit<Container, "id">,
  alloco: string,
): Option.Option<Problem> => {
  const fix = `${alloco} node start ${InstallSettings.shellQuote(name)}`;
  if (restartPolicy !== "always") {
    return Option.some({
      what: `Container ${name} uses restart policy ${restartPolicy}. Set it to always for automatic recovery.`,
      fix,
    });
  }
  return watched
    ? Option.none()
    : Option.some({
        what: `containerd does not watch container ${name}. It will not start it again after a crash or a reboot.`,
        fix,
      });
};

const RESTART = { id: "node-restart-policy", title: "Automatic restart" } as const;

export const restartPolicyCheck = (
  read: Result.Result<Option.Option<Container>, string>,
  alloco: string,
): Option.Option<Check> => {
  if (Result.isFailure(read)) {
    return Option.some({
      ...RESTART,
      status: "report",
      title: "Automatic restart could not be checked",
      found: `Could not read the node's restart policy: ${read.failure}`,
      effect: "Automatic recovery after a crash or reboot could not be checked.",
      fix: [{ text: "Try again when containerd is available." }],
    });
  }
  return Option.map(read.success, (container) =>
    Option.match(restartPolicyProblem(container, alloco), {
      onNone: (): Check => ({
        ...RESTART,
        status: "pass",
        found: `Container ${container.name} uses restart policy always`,
        effect: "Alloco restarts automatically after a crash or a reboot.",
        fix: null,
      }),
      onSome: (problem): Check => ({
        ...RESTART,
        status: "degraded",
        title: "Alloco may not restart by itself",
        found: problem.what,
        effect: "Alloco may not restart after a crash or a reboot.",
        fix: [{ text: "Run this on the host:" }, { command: problem.fix }],
      }),
    }),
  );
};

const iso = (millis: number) => DateTime.formatIso(DateTime.makeUnsafe(millis));

const STAGES = {
  running: "is running",
  rolling_back: "is rolling back",
  awaiting_previous: "waits for the previous release",
} as const;

const UPDATE = { id: "last-update", title: "Last update or restart" } as const;

export const lastUpdateCheck = (
  read: Result.Result<Option.Option<LastUpdate>, string>,
  alloco: string,
): Option.Option<Check> => {
  if (Result.isFailure(read)) {
    return Option.some({
      ...UPDATE,
      status: "report",
      title: "The update record cannot be read",
      found: `update.json is unreadable: ${read.failure}`,
      effect: "Updates and recovery are blocked until the update record can be read.",
      fix: [
        { text: "See how to recover it, on the host:" },
        { command: `${alloco} update status` },
      ],
    });
  }
  return Option.map(read.success, (update): Check => {
    if (update.kind === "restart") return restartCheck(update, alloco);
    switch (update.stage) {
      case "done":
        return {
          ...UPDATE,
          status: "pass",
          found: `Updated to ${update.version} at ${iso(update.at)}`,
          effect: "The update completed.",
          fix: null,
        };
      case "rolled_back":
        return {
          ...UPDATE,
          status: "report",
          title: "The last update was rolled back",
          found: `The update to ${update.version} rolled back at ${iso(update.at)}: ${update.failure ?? "no reason recorded"}`,
          effect: "The previous release is running.",
          fix: [
            { text: "Fix the reported problem, then retry the update." },
            { text: "See the details on the host:" },
            { command: `${alloco} update status` },
          ],
        };
      case "running":
      case "rolling_back":
      case "awaiting_previous":
        return {
          ...UPDATE,
          status: "report",
          title: "An update is not finished",
          found: `The update to ${update.version} ${STAGES[update.stage]}. Last change at ${iso(update.at)}.`,
          effect: "Scheduled backups are paused until the update finishes or rolls back.",
          fix: [{ text: "See the next step on the host:" }, { command: `${alloco} update status` }],
        };
    }
  });
};

/** A restart's record, worded as one: the release never changed. */
const restartCheck = (restart: LastUpdate, alloco: string): Check => {
  switch (restart.stage) {
    case "done":
      return {
        ...UPDATE,
        status: "pass",
        found: `Restarted at ${iso(restart.at)}`,
        effect: "Alloco runs with its saved settings.",
        fix: null,
      };
    case "rolled_back":
      return {
        ...UPDATE,
        status: "report",
        title: "The last restart was rolled back",
        found: `The restart rolled back at ${iso(restart.at)}: ${restart.failure ?? "no reason recorded"}`,
        effect: "Alloco runs as it did before the restart; saved settings still wait for one.",
        fix: [
          { text: "Fix the reported problem in Node › System, then restart again." },
          { text: "See the details on the host:" },
          { command: `${alloco} update status` },
        ],
      };
    case "running":
    case "rolling_back":
    case "awaiting_previous":
      return {
        ...UPDATE,
        status: "report",
        title: "A restart is not finished",
        found: `The restart ${STAGES[restart.stage]}. Last change at ${iso(restart.at)}.`,
        effect: "Scheduled backups are paused until the restart finishes or rolls back.",
        fix: [{ text: "See the next step on the host:" }, { command: `${alloco} update status` }],
      };
  }
};
