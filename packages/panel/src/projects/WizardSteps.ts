import * as Schema from "effect/Schema";
import { Command, UiSchema } from "effect/ui";
import { Html, HtmlCommand } from "effect/ui/html";

import { PlainButton } from "../ui/Button.ts";
import { cn } from "../ui/cn.ts";
import { Hint } from "../ui/Hint.ts";
import { Icon } from "../ui/Icons.ts";
import { CentreSection, StripEdges } from "../ui/SectionNav.ts";
import type { WizardStage } from "./serverWizard.ts";

interface StepsOptions<M> {
  readonly steps: ReadonlyArray<{ readonly id: WizardStage; readonly title: string }>;
  readonly current: number;
  /** The last step that can be opened, or -1 while something is being sent. */
  readonly reachable: number;
  readonly onPick: (stage: WizardStage) => M;
}

const PhoneSteps = <M>(h: Html.H<M>, { steps, current, reachable, onPick }: StepsOptions<M>) =>
  h.nav
    .key("phone-steps")
    .class("group/strip relative border-b px-3")
    .attrs({ "aria-label": "Steps", "data-instant": "Marks where the wizard stands." })
    .children(
      h.ol
        .class(
          "relative no-scrollbar flex h-(--screen-nav) snap-x snap-mandatory items-center overflow-x-auto overscroll-x-contain motion-safe:scroll-smooth",
        )
        .onMount(CentreSection({ at: current }))
        .children(
          steps.map(({ id, title }, index) =>
            h.li
              .key(id)
              .class("flex min-w-0 shrink-0 basis-1/3 snap-start px-0.75")
              .children(
                PlainButton(h)
                  .class(
                    cn(
                      "touch-target h-9 w-full min-w-0 rounded-full border px-1 text-sm font-medium focus-ring-inset",
                      index === current
                        ? "border-brand/35 bg-brand/14 text-brand"
                        : "text-muted-foreground enabled:active:bg-accent disabled:opacity-60",
                    ),
                  )
                  .disabled(index > reachable || index === current)
                  .attrs({ "aria-current": index === current ? "step" : undefined })
                  .on("click", onPick(id))
                  .children(h.span.class("block truncate").children(title)),
              ),
          ),
        ),
      StripEdges(h),
    );

const DeskSteps = <M>(h: Html.H<M>, { steps, current, reachable, onPick }: StepsOptions<M>) =>
  h.nav
    .key("desk-steps")
    .class("border-b bg-muted/25 px-2 py-1 @sm/wizard:px-4 @sm/wizard:py-2")
    .attrs({ "aria-label": "Steps", "data-instant": "Marks where the wizard stands." })
    .children(
      h.ol.class("flex items-center").children(
        steps.map(({ id, title }, index) => {
          const active = index === current;
          const done = index < current;
          return h.li
            .key(id)
            .class("flex flex-auto items-center last:flex-none")
            .children(
              Hint(h, {
                key: `step-${id}`,
                props: {
                  text: active ? null : title,
                  look: "touch-target relative flex h-9 items-center justify-center gap-1.5 rounded-lg px-1 text-sm font-medium focus-ring enabled:hover:bg-accent disabled:cursor-default @sm/wizard:px-2 pointer-coarse:h-8 pointer-coarse:min-w-9",
                  attrs: {
                    ...(active ? { "aria-current": "step" } : {}),
                    ...(active || index > reachable ? { disabled: "" } : {}),
                  },
                },
                onEmit: { Pressed: () => onPick(id) },
                slots: {
                  content: [
                    h.span
                      .class(
                        cn(
                          "grid size-6 shrink-0 place-items-center rounded-full text-xs font-medium tabular-nums",
                          active
                            ? "bg-brand text-primary-foreground"
                            : done
                              ? "bg-success/15 text-success-foreground"
                              : "border text-muted-foreground",
                        ),
                      )
                      .attr("aria-hidden", "true")
                      .children(done ? Icon(h, "check", "size-3.5") : `${index + 1}`),
                    h.span
                      .class(cn(!active && "text-muted-foreground @max-xl/wizard:sr-only"))
                      .children(title),
                  ],
                },
              }),
              index === steps.length - 1
                ? null
                : h.span
                    .class(
                      cn("mx-1 h-px flex-1 @sm/wizard:mx-2", done ? "bg-success/35" : "bg-border"),
                    )
                    .attr("aria-hidden", "true"),
            );
        }),
      ),
    );

export const WizardSteps = <M>(
  h: Html.H<M>,
  options: StepsOptions<M> & { readonly phone: boolean },
) => (options.phone ? PhoneSteps(h, options) : DeskSteps(h, options));

export const WizardHeadingRef = Html.ref("WizardHeading", "h2");

/** Reading starts at the new step's heading, for a keyboard and for a screen reader. */
export const WizardHeading = Html.component({
  name: "WizardHeading",
  props: Schema.Struct({
    stage: Schema.String,
    title: Schema.String,
    /** Whether the wizard opens past its first step. */
    ahead: Schema.Boolean,
  }),
  model: Schema.Struct({}),
  message: UiSchema.TaggedEnum({ ChangedStage: {} }),
}).make({
  init: ($) =>
    $.props.ahead
      ? $.set({}).run(
          HtmlCommand.Focus.make({
            ref: WizardHeadingRef,
            options: { preventScroll: true },
          }).pipe(Command.asNoop),
        )
      : {},
  onPropsChange: ({ stage }, previous) =>
    stage === previous.stage ? undefined : { _tag: "ChangedStage" },
  update: {
    ChangedStage: ($) =>
      $.run(
        HtmlCommand.Focus.make({
          ref: WizardHeadingRef,
          options: { preventScroll: true },
        }).pipe(Command.asNoop),
      ).run(
        HtmlCommand.ScrollIntoView.make({
          ref: WizardHeadingRef,
          options: { block: "start" },
        }).pipe(Command.asNoop),
      ),
  },
  view: (h) =>
    h.h2
      .ref(WizardHeadingRef)
      .class("sr-only scroll-mt-48 outline-none")
      .attr("tabindex", "-1")
      .children(h.props.title),
});
