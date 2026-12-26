import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import type { ToastData } from "effect/ui/kit";

import { explanationOf, type Problem, problemUnder, sentenceOf } from "./problem.ts";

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

/** Offers the undo registered with `Undos` under `id`. */
export const undoTaskNotice = (title: string, id: string) => ({
  ...notice("success", title),
  toast: { ...notice("success", title).toast, id: `${UNDO_TASK}${id}` },
});

/** `title` says what could not be done, as "Could not save paper". A problem of the whole node comes first. */
export const failureNotice = (title: string, problem: Problem) => {
  if (problem.unconfirmed === true) {
    const asked = title.replace(/^Could not (.+)$/u, "You asked to $1.");
    const said = asked === title ? [] : [asked];
    const { toast, _tag } = notice(
      "info",
      problem.title,
      [...said, explanationOf(problem) ?? ""].join(" "),
    );
    return { _tag, toast: { ...toast, id: `unconfirmed:${title}`, priority: "high" as const } };
  }
  if (problem.wholeNode === true)
    return notice("danger", problem.title, `${title}. ${explanationOf(problem) ?? ""}`.trim());
  if (problem.denied === true) {
    const refused = problemUnder(title, problem);
    return notice("danger", refused.title, refused.detail ?? undefined);
  }
  return notice(
    "danger",
    title,
    title === problem.title ? (explanationOf(problem) ?? undefined) : sentenceOf(problem),
  );
};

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
