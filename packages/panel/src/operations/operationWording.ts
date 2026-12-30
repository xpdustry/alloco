import { type Events, OperationSteps, type Runtime, Terminal } from "@alloco/contract";

import type { Tone } from "../ui/Badge.ts";
import { plural } from "../ui/format.ts";

export const humanize = (tag: string) => {
  const words = tag
    .replaceAll(/([a-z])([A-Z])/gu, "$1 $2")
    .replaceAll(/[._-]+/gu, " ")
    .trim()
    .toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
};

const STEP_LABELS: Readonly<Record<OperationSteps.Tag, string>> = {
  "lifecycle.unit.process": "Resolve the image and save the server",
  "lifecycle.unit.resolve": "Resolve the new image and claim its volumes",
  "lifecycle.unit.commitEdit": "Save the changes",
  "lifecycle.unit.limits": "Apply resource limits to the running server",
  "lifecycle.unit.repin": "Resolve the server's image again",
  "lifecycle.unit.repinned": "Save the resolved image",
  "lifecycle.unit.deploy": "Put the new image on the server",
  "lifecycle.unit.delete": "Delete the server and its container",
  "lifecycle.unit.restart": "Start the server",
  "lifecycle.unit.hold": "Reserve the server",
  "lifecycle.unit.watch": "Watch the new image",
  "lifecycle.recipe.check": "Check the recipe's values",
  "lifecycle.recipe.stopWriters": "Stop servers using the volumes",
  "lifecycle.recipe.wipe": "Wipe the volumes",
  "lifecycle.recipe.step": "Run an install step",
  "lifecycle.recipe.restartWriters": "Start the stopped servers again",
  "lifecycle.backup.copy": "Copy the volume into an archive",
  "lifecycle.backup.store": "Store the archive",
  "lifecycle.restore.stop": "Stop servers using the volume",
  "lifecycle.restore.check": "Check the archive",
  "lifecycle.restore.replace": "Replace the volume's files with the archive",
  "lifecycle.restore.start": "Start the stopped servers again",
  "storage.volume.allocate": "Allocate the volume",
  "storage.volume.seed": "Copy the image's files into the volume",
  "storage.volume.handOver": "Set file ownership",
  "storage.volume.permissions": "Set the volume's permissions",
  "storage.files.helper": humanize("storage.files.helper"),
  "storage.files.archive": humanize("storage.files.archive"),
  "storage.files.upload": humanize("storage.files.upload"),
  "build.turn": "Wait for the build before it",
  "build.prepare": "Prepare the build",
  "build.fetch": "Fetch the source",
  "build.buildkit": "Build the image",
  "build.cleanup": "Clean up",
  "build.clearCache": "Wait for running builds, then empty the build cache",
};

const isStepTag = (tag: string): tag is OperationSteps.Tag => Object.hasOwn(STEP_LABELS, tag);

export const stepLabel = (tag: string) => (isStepTag(tag) ? STEP_LABELS[tag] : humanize(tag));

type OperationState = Events.OperationState;
type Operation = Runtime.Operation;

export const OPERATION_STATES = {
  running: { label: "Running", variant: "info" },
  needs_attention: { label: "Needs attention", variant: "warning" },
  done: { label: "Done", variant: "success" },
  failed: { label: "Failed", variant: "destructive" },
  cancelled: { label: "Cancelled", variant: "secondary" },
} as const satisfies Record<OperationState, { readonly label: string; readonly variant: string }>;

export const STEP_TONES: Readonly<Record<Events.StepState, Tone>> = {
  waiting: "idle",
  running: "busy",
  needs_attention: "warn",
  done: "ok",
  failed: "danger",
  cancelled: "idle",
};

export const actorLabel = (actor: string) => {
  if (actor === "system") return "Alloco";
  return actor.startsWith("token:") ? "an agent token" : "a person";
};

export const stepsDone = ({ steps }: Pick<Operation, "steps">) =>
  `${steps.filter(({ state }) => state === "done").length} of ${plural(steps.length, "step")}`;

export const hasIssue = ({ state }: Runtime.OperationStep) =>
  state === "failed" || state === "needs_attention";

/** Cleanup can leave a failed step behind while the operation itself needs attention. */
export const stepToBlame = ({ steps, state }: Operation) => {
  const issues = steps.filter(hasIssue);
  return issues.length === 1 && issues[0]?.state === state ? issues[0] : null;
};

/** The node can only stop an operation while it packs a files archive. */
export const isStoppable = ({ state, steps, machine }: Operation) =>
  (machine === undefined || machine.next === "run_steps") &&
  state === "running" &&
  steps.some((step) => step.tag === OperationSteps.FILES.archive && step.state === "running");

export const plainLog = (output: string) =>
  Terminal.keepStyles(output)
    .split("\u001b")
    .map((part, index) => (index === 0 ? part : part.slice(part.indexOf("m") + 1)))
    .join("")
    .trimEnd();

export const recoveryNotice = (
  operation: Pick<Operation, "state" | "error"> & { readonly cleanup: boolean },
) => {
  switch (operation.state) {
    case "cancelled":
      return {
        type: "success",
        title: operation.cleanup ? "Cleanup finished" : "Operation abandoned",
      } as const;
    case "needs_attention":
      return {
        type: "danger",
        title: operation.cleanup ? "Cleanup is still paused" : "Could not abandon the operation",
        description: operation.error ?? "It still needs attention.",
      } as const;
    case "running":
      return {
        type: "info",
        title: operation.cleanup ? "Cleaning up" : "Abandoning operation",
        description: operation.cleanup
          ? "Alloco is resuming cleanup."
          : "Alloco is stopping its workers.",
      } as const;
    case "done":
      return { type: "info", title: "The operation already finished" } as const;
    case "failed":
      return {
        type: "info",
        title: operation.cleanup
          ? "Cleanup finished after failure"
          : "The operation already failed",
      } as const;
  }
};

const HEADLINE_CHARS = 80;
const FIRST_SENTENCE = /^(.{8,80}?[.!?])\s+(\S.*)$/su;

/**
 * The node says what happened on the first line, and what to do on the rest. A tool may say
 * everything on one long line: then its first sentence comes first, if that is short.
 */
export const errorLines = (error: string) => {
  const [first = "", ...rest] = error.split("\n").filter((line) => line.trim() !== "");
  if (first.length <= HEADLINE_CHARS) return { what: first, rest };
  const [, what, more] = FIRST_SENTENCE.exec(first) ?? [];
  return what === undefined || more === undefined
    ? { what: "This step failed", rest: [first, ...rest] }
    : { what, rest: [more, ...rest] };
};
