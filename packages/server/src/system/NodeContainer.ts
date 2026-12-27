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
import type { UpdateRecord } from "./UpdateRecord.ts";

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

interface Shape {
  /** The node's own container, or `None` when running outside an installed container. */
  readonly container: Effect.Effect<Option.Option<Container>, string>;
  /** The host directory with containerd's images and root filesystems. */
  readonly storageDir: Effect.Effect<Option.Option<string>>;
  readonly lastUpdate: Effect.Effect<Option.Option<UpdateRecord>, string>;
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
  done: "still has cleanup to finish",
} as const;

const UPDATE = { id: "last-update", title: "Last update or restart" } as const;

export const lastUpdateCheck = (
  read: Result.Result<Option.Option<UpdateRecord>, string>,
  alloco: string,
): Option.Option<Check> => {
  if (Result.isFailure(read)) {
    return Option.some({
      ...UPDATE,
      status: "report",
      title: "The update record cannot be read",
      found: read.failure,
      effect: "Updates and recovery are blocked until the update record can be read.",
      fix: [
        { text: "See how to recover it, on the host:" },
        { command: `${alloco} update status` },
      ],
    });
  }
  return Option.map(read.success, (update): Check => {
    const { kind, stage, to, next, updatedAt, failure } = update;
    const restart = kind === "restart";
    const at = iso(updatedAt);
    if (stage === "done" && next === "none") {
      return {
        ...UPDATE,
        status: "pass",
        found: restart ? `Restarted at ${at}` : `Updated to ${to.version} at ${at}`,
        effect: restart ? "Alloco runs with its saved settings." : "The update completed.",
        fix: null,
      };
    }
    const subject = restart ? "The restart" : `The update to ${to.version}`;
    if (stage === "rolled_back") {
      return {
        ...UPDATE,
        status: "report",
        title: `The last ${kind} was rolled back`,
        found: `${subject} rolled back at ${at}: ${failure ?? "no reason recorded"}`,
        effect: restart
          ? "Alloco runs as it did before the restart; saved settings still wait for one."
          : "The previous release is running.",
        fix: [
          {
            text: restart
              ? "Fix the reported problem, then restart again."
              : "Fix the reported problem, then retry the update.",
          },
          { text: "See the details on the host:" },
          { command: `${alloco} update status` },
        ],
      };
    }
    return {
      ...UPDATE,
      status: "report",
      title: restart ? "A restart is not finished" : "An update is not finished",
      found: `${subject} ${STAGES[stage]}. Last change at ${at}.`,
      effect:
        stage === "done"
          ? `Alloco blocks changes and scheduled backups until the ${kind} finishes.`
          : `Scheduled backups are paused until the ${kind} finishes or rolls back.`,
      fix: [{ text: "See the next step on the host:" }, { command: `${alloco} update status` }],
    };
  });
};
