import { Runtime } from "@alloco/contract";
import * as DateTime from "effect/DateTime";
import * as Equal from "effect/Equal";
import { AsyncResult } from "effect/reactivity";
import * as Schema from "effect/Schema";
import { Command, type Query, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { ToastProvider } from "effect/ui/kit";

import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import { AcceptVolumeFiles, PreviewVolumeFiles } from "../backups/backupsApi.ts";
import { theServers } from "../backups/backupWording.ts";
import {
  CHANGED_MEANWHILE,
  Episode,
  episodeOf,
  isOver,
  startsAt,
} from "../backups/volumeEpisode.ts";
import { ConfirmDialog } from "../ui/ConfirmDialog.ts";
import { plural } from "../ui/format.ts";
import { notice } from "../ui/notices.ts";
import { Problem, problemOf } from "../ui/problem.ts";
import { formatRelative, nowStream } from "../ui/RelativeTime.ts";

const KeepFilesMessage = UiSchema.TaggedEnum({
  Opened: {},
  VolumeChanged: {},
  ClickedClose: {},
  ConfirmedKeep: {},
  SucceededKeep: {},
  FailedKeep: { problem: Problem },
  Ticked: { now: Schema.DateTimeUtc },
});

const linesOf = ({ incomplete }: Runtime.Volume, now: DateTime.Utc) => {
  if (incomplete === undefined) return [];
  const { files, safetyAt, starts = [] } = incomplete;
  return [
    files === undefined
      ? "The files there now could not be counted"
      : `${plural(files, "file")} ${files === 1 ? "is" : "are"} there now`,
    safetyAt == null
      ? "There is no safety backup to go back to"
      : `Alloco may later delete the safety backup taken ${formatRelative(DateTime.makeUnsafe(safetyAt), now)}`,
    starts.length === 0
      ? "No server starts"
      : `The ${theServers(starts)} ${starts.length === 1 ? "starts" : "start"}`,
  ];
};

/** The preview of the files the dialog was opened for, never of what came after them. */
const previewOf = (
  read: Query.Result<typeof PreviewVolumeFiles>,
  episode: typeof Episode.Type | null,
) => {
  const volume = retainedQueryValue(read)?.volume ?? null;
  return volume !== null && Equal.equals(episodeOf(volume), episode) ? volume : null;
};

const isSettled = (read: Query.Result<typeof PreviewVolumeFiles>) =>
  AsyncResult.isSuccess(read) && !read.waiting;

const FRESH = { pending: false, problem: null, now: null };

export const KeepFilesDialog = Html.component({
  name: "KeepFilesDialog",
  props: Schema.Struct({ open: Schema.Boolean, volume: Schema.NullOr(Runtime.Volume) }),
  model: Schema.Struct({
    episode: Schema.NullOr(Episode),
    pending: Schema.Boolean,
    problem: Schema.NullOr(Problem),
    now: Schema.NullOr(Schema.DateTimeUtc),
  }),
  message: KeepFilesMessage,
  events: UiSchema.TaggedEnum({ Closed: {} }),
  queries: {
    preview: {
      query: PreviewVolumeFiles,
      args: ({ props: { open, volume } }) =>
        open && volume !== null ? { params: { volumeId: volume.id } } : undefined,
    },
  },
}).make({
  init: ({ props }) => ({ ...FRESH, episode: startsAt(props.volume) }),
  onPropsChange: (props, previous) => {
    if (!props.open) return undefined;
    return previous.open ? KeepFilesMessage.VolumeChanged() : KeepFilesMessage.Opened();
  },
  subscriptions: ({ props }) =>
    props.open ? [nowStream((now) => KeepFilesMessage.Ticked({ now }))] : [],
  update: {
    Opened: ($) => $.evolve({ ...FRESH, episode: startsAt($.props.volume) }),
    VolumeChanged: ($) =>
      isOver($.model, $.props.volume)
        ? $.evolve({ episode: null })
            .send(ToastProvider, CHANGED_MEANWHILE)
            .emit({ _tag: "Closed" })
        : $.model,
    ClickedClose: ($) => $.emit({ _tag: "Closed" }),
    ConfirmedKeep: ($) => {
      const { preview } = $.queries;
      const seen = previewOf(preview, $.model.episode);
      return seen === null || !isSettled(preview) || $.model.pending
        ? $.model
        : $.evolve({ pending: true, problem: null }).run(
            AcceptVolumeFiles.make({
              params: { volumeId: seen.id },
              payload: { revision: seen.revision },
            }).pipe(
              Command.match({
                onSuccess: () => KeepFilesMessage.SucceededKeep(),
                onFailure: (error) => KeepFilesMessage.FailedKeep({ problem: problemOf(error) }),
              }),
            ),
          );
    },
    SucceededKeep: ($) =>
      $.evolve({ pending: false, episode: null })
        .send(ToastProvider, notice("success", "Files kept"))
        .emit({ _tag: "Closed" }),
    FailedKeep: ($, { problem }) => {
      const failed = { pending: false, problem };
      return isOver({ ...$.model, ...failed }, $.props.volume)
        ? $.evolve({ ...failed, episode: null })
            .send(ToastProvider, CHANGED_MEANWHILE)
            .emit({ _tag: "Closed" })
        : $.evolve(failed);
    },
    Ticked: ($, { now }) => $.evolve({ now }),
  },
  view: (h, { episode, pending, problem, now }) => {
    const { preview } = h.queries;
    const seen = previewOf(preview, episode);
    return ConfirmDialog(h, {
      key: "keep",
      props: {
        open: h.props.open,
        title: "Keep the files as they are?",
        description: "Some files may be missing or from before the restore.",
        lines: seen === null || now === null ? [] : linesOf(seen, now),
        confirmLabel: "Keep the files",
        confirmDisabled: seen === null || !isSettled(preview),
        pending,
        problem: problem ?? (AsyncResult.isFailure(preview) ? problemOf(preview.cause) : null),
      },
      onEmit: {
        Confirmed: () => KeepFilesMessage.ConfirmedKeep(),
        Closed: () => KeepFilesMessage.ClickedClose(),
      },
    });
  },
});
