import { Bytes } from "@alloco/contract/pure";

import type { Schemas } from "../api/client.ts";

type Reason = Schemas["PendingRestartReason"];

const AREAS: Readonly<Record<Reason, string>> = {
  image: "image",
  process: "server settings",
  variables: "variables",
  limits_live_failed: "resource limits",
  mounts: "volume mounts",
  ports: "ports",
  files: "managed files",
  startup_memory_flags: "startup memory settings",
};

export const restartLabel = (reasons: ReadonlyArray<Reason>) =>
  reasons.length === 1 && reasons[0] === "limits_live_failed" ? "Limits pending" : "Restart needed";

const conjunction = new Intl.ListFormat("en", { type: "conjunction" });

/** The API identifies affected areas, not individual edits. */
export const restartAreas = (reasons: ReadonlyArray<Reason>) => [
  ...new Set(reasons.map((reason) => AREAS[reason])),
];

export const restartHint = (reasons: ReadonlyArray<Reason>) =>
  reasons.includes("limits_live_failed")
    ? "You can also retry the failed limit update in Settings."
    : null;

export const restartSummary = (reasons: ReadonlyArray<Reason>) => {
  const areas = restartAreas(reasons);
  const changes = areas.length === 0 ? "saved changes" : `changes to ${conjunction.format(areas)}`;
  const summary = `The next restart applies ${changes}.`;
  const hint = restartHint(reasons);
  return hint === null ? summary : `${summary} ${hint}`;
};

const listed = (paths: ReadonlyArray<string>) =>
  paths.length <= 1
    ? (paths[0] ?? "")
    : `${paths.slice(0, -1).join(", ")} and ${paths.at(-1) ?? ""}`;

/** The words of a note that name its paths on demand: the sentence reads without them. */
export const TEMPORARY_STORAGE = "Temporary storage";

/** Where a note's temporary storage is, for whoever asks. */
export const notePaths = (note: Schemas["RestartNote"]) => listed(note.paths);

/**
 * An advisory the next restart settles, in plain words: the memory limit already changed, and the
 * tmpfs it sizes only follows on restart.
 */
export const restartNoteText = (note: Schemas["RestartNote"]) => {
  const size = Bytes.format(note.sizeMiB * Bytes.MiB);
  const next = Bytes.format(note.nextSizeMiB * Bytes.MiB);
  const change = note.nextSizeMiB < note.sizeMiB ? "shrinks" : "grows";
  return `The new memory limit is live. ${TEMPORARY_STORAGE} keeps its ${size} cap until the next restart, which ${change} it to ${next}.`;
};
