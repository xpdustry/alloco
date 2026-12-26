import { Backups } from "@alloco/contract";
import * as Schema from "effect/Schema";
import { Command, UiSchema } from "effect/ui";
import { Html, HtmlCommand } from "effect/ui/html";
import { Field, Input } from "effect/ui/kit";

import { Badge } from "../ui/Badge.ts";
import { Button, buttonLook, PlainButton } from "../ui/Button.ts";
import { cn } from "../ui/cn.ts";
import { plural } from "../ui/format.ts";
import { Glide } from "../ui/Glide.ts";
import { Hint } from "../ui/Hint.ts";
import { Icon } from "../ui/Icons.ts";
import { RemoveButton } from "../ui/RemoveButton.ts";
import { percent, SliderTrack } from "../ui/SliderTrack.ts";
import { INPUT } from "../ui/TextField.ts";
import {
  hintOf,
  KEEP_PROBLEM,
  keepOf,
  PolicyDraft,
  present,
  reachOf,
  summaryOf,
  Tier,
  tierLine,
  TIERS,
  type TierView,
} from "./backupPolicyDraft.ts";

const LadderMessage = UiSchema.TaggedEnum({
  Added: { tier: Tier, keep: Schema.Int },
  Typed: { tier: Tier, text: Schema.String },
  Removed: { tier: Tier },
  Ignored: {},
});
type LadderMessage = typeof LadderMessage.Type;

const LadderEvents = UiSchema.TaggedEnum({
  Typed: { tier: Tier, text: Schema.String },
  Removed: { tier: Tier },
});

const LaneInput = Html.ref("RetentionLane", "input");
const LadderRef = Html.ref("RetentionLadder", "div");
const focus = (ref: Parameters<typeof HtmlCommand.Focus.make>[0]["ref"]) =>
  HtmlCommand.Focus.make({ ref, options: { preventScroll: true } }).pipe(Command.asNoop);

type LadderH = Html.H<LadderMessage>;

const kept = (tier: Tier, keep: number) => LadderMessage.Typed({ tier, text: `${keep}` });

const Timeline = (h: LadderH, tiers: Backups.BackupTiers) => {
  const shown = present(tiers);
  const most = shown.reduce((sum, { keep }) => sum + keep, 0);
  return h.div
    .class("flex flex-col gap-2 rounded-lg border border-border/60 bg-background/40 p-3")
    .children(
      h.div
        .class("flex flex-wrap items-center gap-x-3 gap-y-1")
        .children(
          h.span.class("text-sm font-medium").children(summaryOf(tiers)),
          most === 0
            ? null
            : Badge(h, { variant: "outline", className: "tabular-nums" }).children(
                `Keeps up to ${plural(most, "backup")}`,
              ),
        ),
      h.div
        .class("flex h-2 w-full gap-0.5")
        .attr("aria-hidden", "true")
        .children(
          shown.length === 0 ? h.span.class("h-full flex-1 rounded-full bg-muted") : null,
          shown.map(({ view, keep }) =>
            h.span
              .key(view.tier)
              .class("flex h-full min-w-1.5 motion-safe:transition-all motion-safe:duration-150")
              .style({ flex: `${keep}` })
              .children(
                Hint(h, {
                  key: `part:${view.tier}`,
                  props: {
                    text: tierLine(view, keep),
                    look: cn("h-full w-full rounded-full hover:opacity-80", view.ink),
                    attrs: { tabindex: "-1", "data-touch-exempt": "" },
                  },
                  onEmit: { Pressed: () => LadderMessage.Ignored() },
                }),
              ),
          ),
        ),
      h.ul
        .class("flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground")
        .children(
          shown.map(({ view, keep }) =>
            h.li
              .key(view.tier)
              .class("flex items-center gap-1.5 tabular-nums")
              .children(
                h.span.class("size-1.5 rounded-full", view.ink).attr("aria-hidden", "true"),
                `${view.label} ${keep}`,
              ),
          ),
        ),
    );
};

/** The labels at the ends stay flush with the rail, so they never reach past the dialog. */
const labelBox = (index: number, span: number) => {
  const cell = `min(2.75rem, ${100 / span}%)`;
  const edge = `calc(${cell} / 2 + 0.5rem)`;
  if (index === 0) return { left: "-0.5rem", width: edge };
  if (index === span) return { right: "-0.5rem", width: edge };
  return { left: percent(index / span), width: cell };
};

const labelPlace = (index: number, span: number) => {
  if (index === 0) return "justify-start pl-2";
  if (index === span) return "justify-end pr-2";
  return cn("-translate-x-1/2 justify-center", span > 5 && index % 2 === 1 && "max-sm:hidden");
};

const Stops = (h: LadderH, view: TierView, keep: number, disabled: boolean) => {
  const span = view.stops.length - 1;
  return h.div
    .class("relative h-4 pointer-coarse:h-11")
    .attr("aria-hidden", "true")
    .children(
      view.stops.map((stop, index) =>
        PlainButton(h)
          .key(`${stop}`)
          .class(
            "absolute inset-y-0 flex items-start font-mono text-2xs whitespace-nowrap tabular-nums transition-colors hover:text-foreground",
            labelPlace(index, span),
            keep === stop ? "font-medium text-foreground" : "text-muted-foreground",
          )
          .disabled(disabled)
          .attr("tabindex", "-1")
          .style(labelBox(index, span))
          .on("click", kept(view.tier, stop))
          .children(`${stop}${view.letter}`),
      ),
    );
};

const Lane = (
  h: LadderH,
  view: TierView,
  options: { readonly keep: number; readonly typed: string; readonly disabled: boolean },
) => {
  const { keep, typed, disabled } = options;
  const { tier, label } = view;
  const invalid = keepOf(typed) === null;
  const hint = hintOf(tier);
  return Field(h, {
    key: tier,
    props: { invalid },
    view: (field) =>
      field.root(h.li.class("flex flex-wrap items-start gap-x-3 gap-y-1")).children(
        h.span.class("flex w-28 min-w-0 shrink-0 items-center gap-2 pt-0.5").children(
          h.span.class("size-2 shrink-0 rounded-full", view.ink).attr("aria-hidden", "true"),
          h.span.class("flex min-w-0 flex-col items-start leading-tight").children(
            hint === null
              ? h.span.class("text-sm font-medium").children(label)
              : Hint(h, {
                  key: "about",
                  props: {
                    text: hint,
                    look: "touch-target relative inline-flex items-center gap-1 rounded-sm text-sm font-medium focus-ring",
                  },
                  onEmit: { Pressed: () => LadderMessage.Ignored() },
                  slots: {
                    content: [label, Icon(h, "info", "size-3 text-muted-foreground")],
                  },
                }),
            h.span
              .class("max-w-full truncate text-xs text-muted-foreground tabular-nums")
              .children(reachOf(view, keep)),
          ),
        ),
        h.div.class("order-last w-full pt-1 sm:order-none sm:w-auto sm:min-w-0 sm:flex-1").children(
          h.div.class("mx-2 min-w-0").children(
            SliderTrack(h, {
              key: "track",
              props: {
                label: `${label} backups kept`,
                stops: view.stops,
                amount: keep,
                valueText: `${keep}, ${reachOf(view, keep)}`,
                available: null,
                unlimited: false,
                disabled,
                invalid: false,
                tone: { fill: view.ink, ring: view.ring },
              },
              onEmit: { Picked: ({ stop }) => kept(tier, stop) },
            }),
            Stops(h, view, keep, disabled),
          ),
        ),
        h.span.class("ml-auto flex items-center gap-1 sm:ml-0").children(
          Input(h, {
            element: field.control(
              h.input
                .ref(LaneInput.at(tier))
                .class(cn(INPUT, "h-7 w-16 text-right font-mono tabular-nums desk:text-xs"))
                .attrs({
                  "data-slot": "input",
                  type: "text",
                  inputmode: "numeric",
                  autocomplete: "off",
                  "aria-label": `${label} backup count`,
                }),
            ),
            props: { disabled, value: typed },
            onUpdate: ({ value }) => LadderMessage.Typed({ tier, text: value }),
          }),
          RemoveButton(h, {
            key: "remove",
            label: `Remove ${label.toLowerCase()} tier`,
            disabled,
            onPress: LadderMessage.Removed({ tier }),
          }),
        ),
        invalid
          ? (field
              .error(h.p.class("w-full text-right text-xs text-destructive sm:order-last"))
              ?.children(KEEP_PROBLEM) ?? null)
          : null,
      ),
  });
};

/** How often a policy backs up and how long each backup is kept, one lane per tier. */
export const RetentionLadder = Html.component({
  name: "RetentionLadder",
  props: Schema.Struct({
    /** The counts in force, which a wrong count leaves as they were. */
    tiers: Backups.BackupTiers,
    typed: PolicyDraft.fields.tiers,
    disabled: Schema.Boolean,
  }),
  model: Schema.Struct({}),
  message: LadderMessage,
  events: LadderEvents,
}).make({
  init: () => ({}),
  update: {
    Added: ($, { tier, keep }) =>
      $.emit(LadderEvents.Typed({ tier, text: `${keep}` })).run(focus(LaneInput.at(tier))),
    Typed: ($, { tier, text }) => $.emit(LadderEvents.Typed({ tier, text })),
    Removed: ($, { tier }) => $.emit(LadderEvents.Removed({ tier })).run(focus(LadderRef)),
    Ignored: ($) => $.model,
  },
  view: (h) => {
    const { tiers, typed, disabled } = h.props;
    const lanes = present(tiers);
    const free = TIERS.filter(({ tier }) => typed[tier] === undefined);
    return h.div
      .ref(LadderRef)
      .class("flex flex-col gap-3 outline-none")
      .attr("tabindex", "-1")
      .children(
        Timeline(h, tiers),
        Backups.schedules(tiers)
          ? null
          : h.p
              .class("py-1 text-sm text-destructive")
              .attr("data-instant", "Says at once what is wrong.")
              .children(
                "This policy would never run a backup. Add an hourly, daily, weekly or monthly tier.",
              ),
        Glide(h, {
          content: h.ol.class("flex flex-col gap-4 sm:gap-3 pointer-coarse:gap-1"),
          rows: true,
          children: lanes.map(({ view, keep }) =>
            Lane(h, view, { keep, typed: typed[view.tier] ?? `${keep}`, disabled }),
          ),
        }),
        free.length === 0
          ? h.p
              .class("text-xs leading-6 text-muted-foreground pointer-coarse:leading-11")
              .children("Every tier is added.")
          : h.div.class("flex flex-wrap items-center gap-1.5 pointer-coarse:gap-y-5").children(
              free.map(({ tier, label, ink, keep }) => {
                const hint = hintOf(tier);
                const face = [
                  Icon(h, "plus"),
                  h.span.class("size-1.5 rounded-full", ink).attr("aria-hidden", "true"),
                  label,
                ] as const;
                return hint === null
                  ? Button(h, {
                      size: "xs",
                      className: "rounded-full",
                      label: `Add ${label.toLowerCase()} tier`,
                      disabled,
                      reveals: true,
                      onPress: LadderMessage.Added({ tier, keep }),
                      children: face,
                    })
                  : Hint(h, {
                      key: `add:${tier}`,
                      props: {
                        text: hint,
                        label: `Add ${label.toLowerCase()} tier`,
                        look: buttonLook({ size: "xs", className: "rounded-full" }),
                        attrs: { "data-reveals": "" },
                      },
                      onEmit: { Pressed: () => LadderMessage.Added({ tier, keep }) },
                      slots: { content: face },
                    });
              }),
            ),
      );
  },
});
