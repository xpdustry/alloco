import { Catalog } from "@alloco/contract";
import * as Schema from "effect/Schema";
import { UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { Gate } from "../account/shared/accessGates.ts";
import { Verb } from "../api/serverCommands.ts";
import { BulletList } from "../ui/BulletList.ts";
import { Button, PlainButton } from "../ui/Button.ts";
import { cn } from "../ui/cn.ts";
import { Dialog } from "../ui/Dialog.ts";
import { Icon, IconName, Spinner } from "../ui/Icons.ts";
import { POWER } from "./power.ts";
import { restartReasons, restartWords } from "./restart.ts";
import { verbsOf, viewOf } from "./unitView.ts";

const Interrupting = Schema.Literals(["stop", "restart"]);
type Interrupting = typeof Interrupting.Type;

/** What gets the server another image: a deploy, or the update of a recipe. */
const ImageAction = Schema.Struct({
  label: Schema.String,
  icon: IconName,
  tip: Schema.optionalKey(Schema.String),
  gate: Gate,
  runs: Schema.Boolean,
  loading: Schema.Boolean,
  opensDialog: Schema.Boolean,
});
export type ImageAction = typeof ImageAction.Type;

const PowerSheetMessage = UiSchema.TaggedEnum({
  Opened: {},
  PressedVerb: { verb: Verb },
  PressedBack: {},
  Confirmed: { verb: Interrupting },
  PressedImage: {},
  Closed: {},
});
type H = Html.H<typeof PowerSheetMessage.Type>;

const PowerSheetEvents = UiSchema.TaggedEnum({
  Chosen: { verb: Verb },
  AskedImage: {},
  Closed: {},
});

const CONFIRMS: Readonly<Record<Interrupting, string>> = {
  stop: "Running processes and active connections on this server will stop.",
  restart: "Active connections will be interrupted while the server restarts.",
};

const interrupts = (verb: Verb): verb is Interrupting => verb === "stop" || verb === "restart";

const ActionRow = (
  h: H,
  options: {
    readonly key: string;
    readonly label: string;
    readonly icon: IconName;
    readonly note: string | null;
    readonly busy: boolean;
    readonly disabled: boolean;
    readonly danger: boolean;
    readonly leads: boolean;
    readonly onPress: typeof PowerSheetMessage.Type;
  },
) =>
  PlainButton(h)
    .key(options.key)
    .class(
      cn(
        "flex min-h-14 w-full items-center gap-3 px-4 py-3 text-left focus-ring-inset active:bg-accent disabled:pointer-events-none disabled:opacity-50",
        options.danger && "text-destructive-foreground",
      ),
    )
    .disabled(options.disabled)
    .on("click", options.onPress)
    .children(
      h.span
        .class(
          cn(
            "inline-flex size-5 shrink-0 items-center justify-center",
            !options.danger && "text-muted-foreground",
          ),
        )
        .children(options.busy ? Spinner(h, "size-4") : Icon(h, options.icon, "size-4.5")),
      h.span
        .class("min-w-0 flex-1")
        .children(
          h.span.class("block text-sm font-medium").children(options.label),
          options.note === null
            ? null
            : h.span.class("block text-xs text-muted-foreground").children(options.note),
        ),
      options.leads ? Icon(h, "chevronRight", "size-4 shrink-0 text-muted-foreground") : null,
    );

/** Every way to start, stop or refresh a server on a phone. What interrupts players asks first. */
export const PowerSheet = Html.component({
  name: "PowerSheet",
  props: Schema.Struct({
    open: Schema.Boolean,
    unit: Catalog.Unit,
    busy: Schema.NullOr(Verb),
    gates: Schema.Struct({
      start: Gate,
      stop: Gate,
      restart: Gate,
    }),
    image: Schema.NullOr(ImageAction),
  }),
  model: Schema.Struct({ confirming: Schema.NullOr(Interrupting) }),
  message: PowerSheetMessage,
  events: PowerSheetEvents,
}).make({
  init: () => ({ confirming: null }),
  onPropsChange: (props, previous) =>
    props.open && !previous.open ? PowerSheetMessage.Opened() : undefined,
  update: {
    Opened: ($) => $.set({ confirming: null }),
    PressedVerb: ($, { verb }) =>
      interrupts(verb)
        ? $.set({ confirming: verb })
        : $.set($.model).emit(PowerSheetEvents.Chosen({ verb })),
    PressedBack: ($) => $.set({ confirming: null }),
    Confirmed: ($, { verb }) => $.set($.model).emit(PowerSheetEvents.Chosen({ verb })),
    PressedImage: ($) => $.set($.model).emit(PowerSheetEvents.AskedImage()),
    Closed: ($) => $.set($.model).emit(PowerSheetEvents.Closed()),
  },
  view: (h, model) => {
    const { unit, busy, gates, image } = h.props;
    const verbs = verbsOf(unit);
    const confirming =
      model.confirming !== null && verbs.includes(model.confirming) ? model.confirming : null;
    const reasons = restartReasons(unit);
    const words = reasons === null ? null : restartWords(reasons);
    const gate = (verb: Verb) => gates[verb === "skip-wait" ? "start" : verb];
    const shared = { open: h.props.open, onClose: PowerSheetMessage.Closed() };
    if (confirming !== null) {
      const allowed = gate(confirming);
      return Dialog(h, {
        ...shared,
        key: "sheet",
        title: `${POWER[confirming].label} ${unit.name}?`,
        description: CONFIRMS[confirming],
        body: () => [
          allowed.allowed
            ? null
            : h.p.class("text-xs text-destructive-foreground").children(allowed.reason),
        ],
        footer: () => [
          Button(h, { onPress: PowerSheetMessage.PressedBack(), children: ["Back"] }),
          Button(h, {
            variant: "destructive",
            loading: busy === confirming,
            disabled: !allowed.allowed || busy !== null,
            onPress: PowerSheetMessage.Confirmed({ verb: confirming }),
            children: [`${POWER[confirming].label} server`],
          }),
        ],
      });
    }
    return Dialog(h, {
      ...shared,
      key: "sheet",
      title: unit.name,
      description: viewOf(unit).label,
      body: () => [
        words === null
          ? null
          : h.div
              .key("changes")
              .class("-mt-2 mb-3 flex flex-col gap-2 text-sm text-muted-foreground")
              .children(
                h.p(words.description),
                words.lines.length === 0 ? null : BulletList(h, words.lines, words.label),
                words.notes.map((note) => h.p.key(note).children(note)),
              ),
        h.div
          .key("actions")
          .class("-mx-4 divide-y border-t")
          .children(
            verbs.map((verb) =>
              ActionRow(h, {
                key: verb,
                label: POWER[verb].label,
                icon: POWER[verb].icon,
                note: gate(verb).allowed
                  ? busy === verb
                    ? "In progress…"
                    : null
                  : gate(verb).reason,
                busy: busy === verb,
                disabled: !gate(verb).allowed || busy !== null,
                danger: verb === "stop",
                leads: interrupts(verb),
                onPress: PowerSheetMessage.PressedVerb({ verb }),
              }),
            ),
            image === null
              ? null
              : ActionRow(h, {
                  key: "image",
                  label: image.label,
                  icon: image.icon,
                  note: image.gate.reason ?? image.tip ?? null,
                  busy: image.runs || image.loading,
                  disabled: !image.gate.allowed || image.loading,
                  danger: false,
                  leads: image.opensDialog,
                  onPress: PowerSheetMessage.PressedImage(),
                }),
          ),
      ],
    });
  },
});
