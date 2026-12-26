import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";

import { ROUND } from "./Button.ts";
import { cn } from "./cn.ts";
import { Icon } from "./Icons.ts";
import { type Artwork, Imprime } from "./Imprime.ts";
import { Link } from "./Link.ts";
import type { ShellKind } from "./Viewport.ts";

export interface Up {
  readonly to: string;
  readonly label: string;
}

const Heading = <M>(h: Html.H<M>, className: string) =>
  h.h1
    .class(cn("font-heading tracking-heading outline-none", className))
    .attrs({ tabindex: "-1", "data-page-heading": "" });

const Skeleton = <M>(h: Html.H<M>, className: string) =>
  h.div
    .class(cn("animate-pulse rounded-md bg-muted motion-reduce:animate-none", className))
    .attr("data-slot", "skeleton");

export const ScreenHeader = <
  M,
  const Meta extends View.Children<M> = [],
  const Actions extends View.Children<M> = [],
  const Nav extends View.Children<M> = [],
  const Titled extends View.Children<M> = [],
  const Beside extends View.Children<M> = [],
>(
  h: Html.H<M>,
  options: {
    readonly title: string | undefined;
    /** Shown after the title, which gives way to it. */
    readonly beside?: Beside | undefined;
    /** Stands in for the title's text, such as a button that switches between projects. */
    readonly heading?: Titled | undefined;
    readonly meta?: Meta | undefined;
    readonly artwork?: Artwork | undefined;
    readonly up?: Up | undefined;
    readonly actions?: Actions | undefined;
    readonly nav?: Nav | undefined;
  },
) =>
  h.header.attrs({ "data-screen-header": "", "data-chrome-bar": "" }).children(
    Imprime(h, {
      artwork: options.artwork,
      children: [
        h.div
          .attr("data-screen-bar", "")
          .children(
            options.up === undefined
              ? null
              : Link(h, options.up.to, "up")
                  .class(ROUND)
                  .attr("aria-label", `Back to ${options.up.label}`)
                  .children(Icon(h, "chevronLeft")),
            h.div
              .attr("data-screen-title", "")
              .children(
                options.title === undefined
                  ? Skeleton(h, "my-1 h-5 w-32 max-w-full bg-foreground/15")
                  : h.div
                      .class(
                        options.beside === undefined
                          ? "contents"
                          : "flex min-w-0 items-center gap-2",
                      )
                      .children(
                        Heading(
                          h,
                          "min-w-0 truncate text-xl leading-6 [@media(height<31.25rem)]:text-base",
                        ).children(options.heading ?? options.title),
                        options.beside,
                      ),
                options.meta === undefined
                  ? null
                  : h.div
                      .class(
                        "flex h-4 min-w-0 items-center gap-1.5 overflow-hidden text-xs whitespace-nowrap text-foreground/85 tabular-nums",
                      )
                      .children(options.meta),
              ),
            options.actions === undefined
              ? null
              : h.div.attr("data-screen-actions", "").children(options.actions),
          ),
      ],
    }),
    options.nav,
  );

const WIDTHS = { content: "max-w-400", form: "max-w-184" } as const;

export const Page = <
  M,
  const C extends View.Children<M>,
  const Meta extends View.Children<M> = [],
  const Actions extends View.Children<M> = [],
  const PhoneActions extends View.Children<M> = [],
  const Nav extends View.Children<M> = [],
  const Leading extends View.Children<M> = [],
  const Titled extends View.Children<M> = [],
  const PhoneTitled extends View.Children<M> = [],
  const PhoneMeta extends View.Children<M> = [],
  const Eyebrow extends View.Children<M> = [],
>(
  h: Html.H<M>,
  options: {
    readonly shell: ShellKind;
    readonly title: string | undefined;
    /** Stand in for the title's text on each shell. */
    readonly heading?: Titled;
    readonly phoneHeading?: PhoneTitled;
    readonly phoneMeta?: PhoneMeta;
    readonly leading?: Leading;
    readonly eyebrow?: Eyebrow;
    /** A sentence in place of `meta` under a desktop title. */
    readonly about?: string | undefined;
    /** Stacks the actions under a title that needs the room, by the width of the page. */
    readonly stacks?: boolean;
    readonly meta?: Meta;
    readonly actions?: Actions;
    readonly phoneActions?: PhoneActions;
    readonly printed?: boolean;
    readonly artwork?: Artwork | undefined;
    readonly up?: Up;
    readonly nav?: Nav;
    readonly width?: keyof typeof WIDTHS;
    readonly pane?: boolean;
    readonly children: C;
  },
) => {
  const phone = options.shell === "phone";
  const column = cn("mx-auto w-full min-w-0", WIDTHS[options.width ?? "content"]);
  const printed = options.printed === true;
  const deskHeader = h.header
    .class(
      options.stacks === true
        ? "flex items-center justify-between gap-2.5 @max-[48rem]/page:flex-col @max-[48rem]/page:items-start"
        : "flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between",
      printed && "min-h-22 px-6 py-4",
    )
    .children(
      h.div
        .class("flex min-h-12 max-w-full min-w-0 items-center gap-3")
        .children(
          options.leading,
          h.div
            .class("min-w-0")
            .children(
              options.eyebrow === undefined
                ? null
                : h.div
                    .class(
                      "mb-1 flex min-w-0 items-center gap-1.5 text-xs wrap-anywhere text-muted-foreground",
                    )
                    .children(options.eyebrow),
              options.title === undefined
                ? Skeleton(h, "h-7 w-48")
                : Heading(
                    h,
                    cn("wrap-anywhere", printed ? "text-3xl leading-tight" : "text-xl leading-7"),
                  ).children(options.heading ?? options.title),
              options.about === undefined && options.meta === undefined
                ? null
                : h.div
                    .class(
                      "mt-0.5 flex min-h-5 min-w-0 flex-wrap items-center gap-x-3 gap-y-0.5 text-sm leading-5 wrap-anywhere tabular-nums",
                      printed ? "text-foreground/85" : "text-muted-foreground",
                    )
                    .children(options.about ?? options.meta),
            ),
        ),
      options.actions === undefined
        ? null
        : h.div.class("flex shrink-0 flex-wrap items-center gap-2").children(options.actions),
    );
  return h.div
    .class(
      "flex w-full min-w-0 flex-1 flex-col desk:page-gap-7 desk:pt-6 desk:pr-[calc(--spacing(6)-var(--scroll-inset,0px))] desk:pb-12 desk:pl-6",
    )
    .attr("data-panel-page", "")
    .children(
      phone
        ? ScreenHeader(h, {
            title: options.title,
            heading: options.phoneHeading,
            meta: options.phoneMeta ?? options.meta ?? options.eyebrow,
            artwork: options.artwork,
            up: options.up,
            actions: options.phoneActions,
            nav: options.nav,
          }).key("header")
        : h.div
            .key("desk-header")
            .class("@container/page", column)
            .children(
              printed
                ? Imprime(h, {
                    artwork: options.artwork,
                    className: "rounded-xl ring-1 ring-foreground/10",
                    children: [deskHeader],
                  })
                : deskHeader,
            ),
      phone || options.nav === undefined
        ? null
        : h.div.key("desk-nav").class(column).children(options.nav),
      h.div
        .key("content")
        .class(
          column,
          "@container/page flex flex-1 flex-col desk:page-gap-7",
          options.pane !== true && "phone:gap-6 phone:page-gutter",
        )
        .attr("data-page-content", "")
        .children(options.children),
    );
};
