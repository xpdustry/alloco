import type { Component, View } from "effect/ui";
import type { Html } from "effect/ui/html";
import { Collapsible } from "effect/ui/kit";

import { UnfoldArrivals } from "./Disclosure.ts";

type Built<M, Tag extends "button" | "div" | "li"> = ReturnType<Html.H<M>[Tag]["class"]>;

type PartsOf<C> =
  C extends Component.Headless<
    infer _P,
    infer _E,
    infer Parts,
    infer _R,
    infer _Rcv,
    infer _Sh,
    infer _SV,
    infer _Rp,
    infer _K,
    infer _Model,
    infer _Msg,
    infer _L
  >
    ? Parts
    : never;

export type FoldParts = PartsOf<typeof Collapsible>;

/** What a fold opens on, with the shared motion. It is not in the page while the fold is shut. */
export const FoldContent = <M, const C extends View.Children<M>>(
  h: Html.H<M>,
  fold: FoldParts,
  children: C,
  className?: string,
) =>
  fold
    .panel(h.div.attr("data-slot", "disclosure-panel"))
    ?.children(
      h.div(
        h.div
          .class("flow-root", className)
          .attr("data-slot", "fold")
          .onMount(UnfoldArrivals())
          .children(children),
      ),
    );

/** A row or a card that folds and draws its own trigger. End it with `FoldContent`. */
export const Folding = <M, R>(
  h: Html.H<M>,
  options: {
    readonly key: string;
    readonly open: boolean;
    readonly onToggle: (open: boolean) => M;
    readonly view: (fold: FoldParts) => View.Content<M, R>;
  },
) =>
  Collapsible(h, {
    key: options.key,
    props: { open: options.open },
    onEmit: { Toggled: ({ open }) => options.onToggle(open), Settled: () => undefined },
    view: options.view,
  });

/** Opens and closes content for a button that stands elsewhere. */
export const FoldPanel = <M, const C extends View.Children<M>>(
  h: Html.H<M>,
  options: {
    readonly key: string;
    readonly id?: string;
    readonly open: boolean;
    readonly children: C;
  },
) =>
  Collapsible(h, {
    key: options.key,
    props: { open: options.open },
    onEmit: { Toggled: () => undefined, Settled: () => undefined },
    view: (fold) =>
      fold
        .root(h.div.attr("id", options.id))
        .children(
          fold
            .panel(h.div.attr("data-slot", "disclosure-panel"))
            ?.children(
              h.div(
                h.div
                  .class("flow-root")
                  .attr("data-slot", "fold")
                  .onMount(UnfoldArrivals())
                  .children(options.children),
              ),
            ),
        ),
  });

/** Opens and closes content under a header that the caller draws around the trigger. */
export const Fold = <
  M,
  const H extends View.Children<M>,
  const C extends View.Children<M>,
  Root extends Built<M, "div"> | Built<M, "li"> = Built<M, "div">,
>(
  h: Html.H<M>,
  options: {
    readonly key: string;
    readonly open: boolean;
    readonly onToggle: (open: boolean) => M;
    readonly root?: Root;
    readonly head: (trigger: (button: Built<M, "button">) => Built<M, "button">) => H;
    /** Leaves closed content in the page for the browser's own search. */
    readonly findable?: boolean;
    readonly children: C;
  },
) =>
  Collapsible(h, {
    key: options.key,
    props: { open: options.open, hiddenUntilFound: options.findable === true },
    onEmit: {
      Toggled: ({ open }) => options.onToggle(open),
      Settled: () => undefined,
    },
    view: (fold) =>
      fold.root(options.root ?? h.div.attrs({})).children(
        options.head((button) => fold.trigger(button)),
        fold
          .panel(h.div.attr("data-slot", "disclosure-panel"))
          ?.children(
            h.div(
              h.div
                .class("flow-root")
                .attr("data-slot", "fold")
                .onMount(UnfoldArrivals())
                .children(options.children),
            ),
          ),
      ),
  });
