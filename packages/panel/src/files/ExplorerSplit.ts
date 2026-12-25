import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Command, Mount, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { followChoice, KeepChoice } from "../browser/localChoices.ts";
import { cn } from "../ui/cn.ts";
import { watchSize } from "../ui/watchSize.ts";

const TREE_MIN = 224;
const TREE_MAX = 640;
const PANE_MIN = 352;
const STEP = 16;
const WIDTH = "alloco_files_tree_width";

const between = (width: number, max: number) => Math.min(max, Math.max(TREE_MIN, width));

const SplitMessage = UiSchema.TaggedEnum({
  MeasuredRow: { width: Schema.Finite },
  MeasuredTree: { width: Schema.Finite },
  ChangedSaved: { saved: Schema.NullOr(Schema.Finite) },
  Grabbed: {},
  Moved: { by: Schema.Finite },
  Released: {},
  Lost: {},
  PickedWidth: { width: Schema.NullOr(Schema.Finite) },
});

const widthsOf = (node: HTMLElement) =>
  Stream.callback<number>((queue) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const read = () => Queue.offerUnsafe(queue, node.getBoundingClientRect().width);
        const unwatch = watchSize([node], read);
        read();
        return unwatch;
      }),
      (unwatch) => Effect.sync(unwatch),
    ),
  ).pipe(Stream.changes);

const RowWidth = Mount.makeStream("ExplorerRowWidth", {}, (node: HTMLElement) =>
  Stream.map(widthsOf(node), (width) => SplitMessage.MeasuredRow({ width })),
);

const TreeWidth = Mount.makeStream("ExplorerTreeWidth", {}, (node: HTMLElement) =>
  Stream.map(widthsOf(node), (width) => SplitMessage.MeasuredTree({ width })),
);

type SplitMessage = typeof SplitMessage.Type;

const EdgeDrag = Mount.makeStream("ExplorerEdgeDrag", {}, (edge: HTMLElement) =>
  Stream.callback<SplitMessage>((queue) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const listeners = new AbortController();
        const { signal } = listeners;
        const emit = (message: SplitMessage) => Queue.offerUnsafe(queue, message);
        let grab: { readonly pointer: number; readonly x: number } | null = null;
        const letGo = (event: PointerEvent, message: SplitMessage) => {
          if (grab?.pointer !== event.pointerId) return;
          grab = null;
          emit(message);
        };
        edge.addEventListener(
          "pointerdown",
          (event) => {
            if (event.button !== 0 || !event.isPrimary) return;
            edge.focus({ preventScroll: true });
            edge.setPointerCapture(event.pointerId);
            grab = { pointer: event.pointerId, x: event.clientX };
            emit(SplitMessage.Grabbed());
          },
          { signal },
        );
        edge.addEventListener(
          "pointermove",
          (event) => {
            if (grab?.pointer === event.pointerId)
              emit(SplitMessage.Moved({ by: event.clientX - grab.x }));
          },
          { signal },
        );
        edge.addEventListener("pointerup", (event) => letGo(event, SplitMessage.Released()), {
          signal,
        });
        edge.addEventListener("lostpointercapture", (event) => letGo(event, SplitMessage.Lost()), {
          signal,
        });
        return listeners;
      }),
      (listeners) => Effect.sync(() => listeners.abort()),
    ),
  ),
);

/** The file tree beside the pane, and the edge between them to drag. */
export const ExplorerSplit = Html.component({
  name: "ExplorerSplit",
  props: Schema.Struct({
    phone: Schema.Boolean,
    closed: Schema.Boolean,
    treeClass: Schema.String,
  }),
  model: Schema.Struct({
    saved: Schema.NullOr(Schema.Finite),
    grabbed: Schema.NullOr(Schema.Finite),
    dragged: Schema.NullOr(Schema.Finite),
    row: Schema.Finite,
    tree: Schema.Finite,
  }),
  message: SplitMessage,
  slots: ["tree", "pane"],
}).make({
  init: () => ({ saved: null, grabbed: null, dragged: null, row: 0, tree: 0 }),
  update: {
    MeasuredRow: ($, { width }) => $.evolve({ row: width }),
    MeasuredTree: ($, { width }) => $.evolve({ tree: width }),
    ChangedSaved: ($, { saved }) => $.evolve({ saved }),
    Grabbed: ($) => $.evolve({ grabbed: $.model.tree }),
    Moved: ($, { by }) => {
      const { grabbed, dragged, row } = $.model;
      if (grabbed === null) return $.model;
      const next = between(grabbed + by, between(row - PANE_MIN, TREE_MAX));
      return dragged === null && next === grabbed ? $.model : $.evolve({ dragged: next });
    },
    Released: ($) => {
      const { dragged } = $.model;
      const next = $.evolve({ grabbed: null, dragged: null, saved: dragged ?? $.model.saved });
      return dragged === null
        ? next
        : next.run(
            KeepChoice.make({ key: WIDTH, value: `${Math.round(dragged)}` }).pipe(Command.asNoop),
          );
    },
    Lost: ($) => $.evolve({ grabbed: null, dragged: null }),
    PickedWidth: ($, { width }) =>
      $.evolve({ saved: width, grabbed: null, dragged: null }).run(
        KeepChoice.make({ key: WIDTH, value: width === null ? "" : `${Math.round(width)}` }).pipe(
          Command.asNoop,
        ),
      ),
  },
  subscriptions: () => [
    followChoice(WIDTH, (value) =>
      SplitMessage.ChangedSaved({
        saved: value !== null && /^\d{1,5}$/u.test(value) ? Number(value) : null,
      }),
    ),
  ],
  view: (h, { saved, dragged, row, tree }) => {
    const { phone, closed, treeClass } = h.props;
    const max = between(row - PANE_MIN, TREE_MAX);
    const chosen = dragged ?? saved;
    const width = chosen === null ? tree : between(chosen, max);
    const steps: Readonly<Record<string, number>> = {
      ArrowLeft: width - STEP,
      ArrowRight: width + STEP,
      Home: TREE_MIN,
      End: max,
    };
    return h.div
      .class("flex min-h-0 min-w-0 flex-1 flex-row overflow-hidden")
      .onMount(RowWidth())
      .children(
        h.div
          .key("tree")
          .class(
            cn(
              "files-explorer flex min-h-0 min-w-0 flex-col @max-xl/files:flex-1 @xl/files:flex-none @xl/files:flex-row @xl/files:justify-end",
              treeClass,
            ),
          )
          .id(h.id("explorer"))
          .attr("data-state", closed ? "closed" : "open")
          .style(
            chosen === null
              ? {}
              : {
                  "--explorer-width": `clamp(${TREE_MIN}px, ${between(chosen, TREE_MAX)}px, max(${TREE_MIN}px, 100cqi - ${PANE_MIN}px))`,
                },
          )
          .children(
            h.div
              .class(
                "flex min-h-0 min-w-0 flex-col @max-xl/files:flex-1 @xl/files:flex-none @xl/files:border-r",
              )
              .attr("data-slot", "explorer-inner")
              .onMount(TreeWidth())
              .children(h.slots.tree),
          ),
        phone || closed
          ? null
          : h.div
              .key("edge")
              .class("explorer-edge @max-xl/files:hidden")
              .attrs({
                role: "separator",
                tabindex: "0",
                "aria-label": "Resize explorer",
                "aria-orientation": "vertical",
                "aria-controls": h.id("explorer"),
                "aria-valuemin": `${TREE_MIN}`,
                "aria-valuemax": `${Math.round(max)}`,
                "aria-valuenow": `${Math.round(width)}`,
                "aria-valuetext": `${Math.round(width)} pixels`,
                "data-dragging": dragged === null ? undefined : "",
              })
              .on("dblclick", SplitMessage.PickedWidth({ width: null }))
              .on(
                "keydown",
                ({ key, alt, ctrl, meta }) => {
                  const next = steps[key];
                  return next === undefined || alt || ctrl || meta
                    ? undefined
                    : SplitMessage.PickedWidth({ width: between(next, max) });
                },
                { preventDefault: true },
              )
              .onMount(EdgeDrag()),
        h.slots.pane,
      );
  },
});
