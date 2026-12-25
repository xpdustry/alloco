import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import type { ToastData } from "effect/ui/kit";

import { explanationOf, type Problem, sentenceOf } from "./problem.ts";

export type Tone = "info" | "success" | "danger";

interface Notice {
  readonly _tag: "RequestedAdd";
  readonly toast: ToastData;
}

export const notice = (type: Tone, title: string, description?: string) => ({
  _tag: "RequestedAdd" as const,
  toast: {
    id: `${type}:${title}`,
    title,
    type,
    priority: type === "danger" ? ("high" as const) : ("low" as const),
    ...(description === undefined ? {} : { description }),
  },
});

export const UNDO = "undo-choice:";

/** Offers to put a remembered choice back to `value`. */
export const undoNotice = (title: string, description: string, key: string, value: string) => ({
  ...notice("info", title, description),
  toast: { ...notice("info", title, description).toast, id: `${UNDO}${key}=${value}` },
});

export const UNDO_TASK = "undo-task:";

export const LINKED = "linked:";

/** Offers to open `path`. */
export const linkedNotice = (
  title: string,
  link: { readonly label: string; readonly path: string },
) => ({
  ...notice("success", title),
  toast: { ...notice("success", title).toast, id: `${LINKED}${link.label}=${link.path}` },
});

/** Offers the undo registered with `Undos` under `id`. */
export const undoTaskNotice = (title: string, id: string) => ({
  ...notice("success", title),
  toast: { ...notice("success", title).toast, id: `${UNDO_TASK}${id}` },
});

export const failureNotice = (title: string, problem: Problem) =>
  notice(
    "danger",
    title,
    title === problem.title ? (explanationOf(problem) ?? undefined) : sentenceOf(problem),
  );

/** Posts notices for the `Toaster`, which loads with the shell. They wait here until it reads them. */
export class Notices extends Context.Service<
  Notices,
  {
    readonly post: (notice: Notice) => Effect.Effect<void>;
    readonly posted: Stream.Stream<Notice>;
  }
>()("panel/Notices") {
  static readonly layer = Layer.effect(
    Notices,
    Effect.map(Queue.sliding<Notice>(16), (queue) => ({
      post: (each) => Effect.asVoid(Queue.offer(queue, each)),
      posted: Stream.fromQueue(queue),
    })),
  );
}
