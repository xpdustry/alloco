import { Ids, type Runtime } from "@alloco/contract";
import * as Equal from "effect/Equal";
import * as Schema from "effect/Schema";

import { notice } from "../ui/notices.ts";
import type { Problem } from "../ui/problem.ts";

/** What someone decides about when a dialog opens: these files, after this restore. */
export const Episode = Schema.Struct({
  volumeId: Ids.VolumeId,
  revision: Schema.Finite,
  operation: Schema.NullOr(Ids.OperationId),
  safety: Schema.NullOr(Ids.BackupId),
  available: Schema.Boolean,
});
type Episode = typeof Episode.Type;

export const episodeOf = ({ id, revision, incomplete }: Runtime.Volume): Episode => ({
  volumeId: id,
  revision,
  operation: incomplete?.operation ?? null,
  safety: incomplete?.safety ?? null,
  available: incomplete?.available ?? false,
});

export const startsAt = (volume: Runtime.Volume | null) =>
  volume === null ? null : episodeOf(volume);

/** Whether the volume moved on under a dialog that has sent nothing. One that has shows its result. */
export const isOver = (
  dialog: {
    readonly episode: Episode | null;
    readonly pending: boolean;
    readonly problem: Problem | null;
  },
  volume: Runtime.Volume | null,
) =>
  dialog.episode !== null &&
  !dialog.pending &&
  dialog.problem?.unconfirmed !== true &&
  (volume === null || !Equal.equals(dialog.episode, episodeOf(volume)));

export const CHANGED_MEANWHILE = notice(
  "info",
  "The volume changed meanwhile",
  "Look at it again before you decide.",
);
