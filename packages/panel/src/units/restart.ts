import { Bytes } from "@alloco/contract/pure";

import type { Schemas } from "../api/client.ts";

type Reason = Schemas["PendingRestartReason"];

const CHIPS: Readonly<Record<Reason, string>> = {
  image: "Image",
  process: "Process",
  variables: "Variables",
  limits_live_failed: "Resources",
  mounts: "Mounts",
  ports: "Ports",
  files: "Files",
  startup_memory_flags: "Memory start settings",
  cpu_pins: "Pinned cores",
};

/** One chip per kind of change a restart applies, in the order the server reports them. */
export const restartChips = (reasons: ReadonlyArray<Reason>): ReadonlyArray<string> => [
  ...new Set(reasons.map((reason) => CHIPS[reason])),
];

export const restartTitle = (reasons: ReadonlyArray<Reason>) => {
  const count = restartChips(reasons).length;
  return `Restart to apply ${count} change${count === 1 ? "" : "s"}`;
};

const listed = (paths: ReadonlyArray<string>) =>
  paths.length <= 1
    ? (paths[0] ?? "")
    : `${paths.slice(0, -1).join(", ")} and ${paths.at(-1) ?? ""}`;

/** An advisory the next restart settles, in one sentence. */
export const restartNoteText = (note: Schemas["RestartNote"]) => {
  const size = Bytes.format(note.sizeMiB * Bytes.MiB);
  const next = Bytes.format(note.nextSizeMiB * Bytes.MiB);
  const verb = note.paths.length === 1 ? "stays" : "stay";
  return `${listed(note.paths)} ${verb} at ${size} until next restart, then ${next}.`;
};
