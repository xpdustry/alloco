import { Access } from "@alloco/contract";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import { UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { MAX_INVITE_SCOPES, setInviteScope } from "../account/shared/inviteDetails.ts";
import { Badge } from "../ui/Badge.ts";
import { Button, PlainButton } from "../ui/Button.ts";
import { ProblemBanner } from "../ui/Callout.ts";
import { cn } from "../ui/cn.ts";
import { FilterField } from "../ui/FilterField.ts";
import { FIELD_LABEL } from "../ui/FormField.ts";
import { CheckboxControl, Pills } from "../ui/FormRows.ts";
import { Glide } from "../ui/Glide.ts";
import { Icon } from "../ui/Icons.ts";
import { Problem } from "../ui/problem.ts";
import { scopeIcon } from "./InviteScopes.ts";
import { ENTIRE_ORGANISATION, type ScopeChoice } from "./scopeChoices.ts";

const FILTERED_FROM = 7;

const Choice = Schema.Struct({
  scope: Access.Scope,
  kind: Schema.Literals(["project", "unit"]),
  label: Schema.String,
  name: Schema.String,
  group: Schema.String,
});

const PickerMessage = UiSchema.TaggedEnum({
  PickedMode: { mode: Schema.String },
  UpdatedQuery: { query: Schema.String },
  Toggled: { scope: Access.Scope, on: Schema.Boolean },
  ClickedClear: {},
  ClickedRetry: {},
});
const Message = PickerMessage;

const PickerEvents = UiSchema.TaggedEnum({
  Changed: { scopes: Schema.NullOr(Schema.Array(Access.Scope)) },
  Retried: {},
});

/** As tall with none picked as with two lines of them, so a pick does not move the list above. */
const PICKED = "h-17 rounded-lg border border-dashed p-1.5 pointer-coarse:h-25";

export const InviteScopePicker = Html.component({
  name: "InviteScopePicker",
  props: Schema.Struct({
    scopes: Schema.NullOr(Schema.Array(Access.Scope)),
    choices: Schema.Array(Choice),
    denied: Schema.Array(Access.Scope),
    entireDenied: Schema.Boolean,
    loading: Schema.Boolean,
    problem: Schema.NullOr(Problem),
    disabled: Schema.Boolean,
  }),
  model: Schema.Struct({ query: Schema.String }),
  message: Message,
  events: PickerEvents,
}).make({
  init: () => ({ query: "" }),
  update: {
    PickedMode: ($, { mode }) => {
      const specific = mode === "specific";
      return specific === ($.props.scopes !== null)
        ? $.model
        : $.emit(PickerEvents.Changed({ scopes: specific ? [] : null }));
    },
    UpdatedQuery: ($, { query }) => $.evolve({ query }),
    Toggled: ($, { scope, on }) =>
      $.emit(PickerEvents.Changed({ scopes: setInviteScope($.props.scopes ?? [], scope, on) })),
    ClickedClear: ($) => $.emit(PickerEvents.Changed({ scopes: [] })),
    ClickedRetry: ($) => $.emit(PickerEvents.Retried()),
  },
  view: (h, { query }) => {
    const { scopes, choices, denied, entireDenied, loading, problem, disabled } = h.props;
    const picked = scopes ?? [];
    const full = picked.length >= MAX_INVITE_SCOPES;
    const wanted = query.trim().toLowerCase();
    const shown = choices.filter(
      ({ label, group }) =>
        Str.isEmpty(wanted) || `${label}\n${group}`.toLowerCase().includes(wanted),
    );
    const groups = [...Map.groupBy(shown, ({ group }) => group)];
    const row = (choice: ScopeChoice) => {
      const checked = picked.includes(choice.scope);
      return h.li
        .key(choice.scope)
        .class("flex items-center gap-2.5 px-3 py-1.5 text-sm pointer-coarse:min-h-11")
        .children(
          CheckboxControl(h, {
            key: choice.scope,
            label: choice.label,
            checked,
            disabled: disabled || (!checked && full),
            onToggle: (on) => Message.Toggled({ scope: choice.scope, on }),
          }),
          Icon(h, scopeIcon(choice.scope), "size-3.5 text-muted-foreground"),
          h.span.class("min-w-0 flex-1 truncate").attr("aria-hidden", "true").children(choice.name),
          denied.includes(choice.scope)
            ? h.span.class("shrink-0 text-xs text-destructive").children("Not allowed")
            : null,
        );
    };
    const list =
      choices.length === 0
        ? h.p
            .class("text-xs text-muted-foreground")
            .children(
              loading
                ? "Loading projects and servers…"
                : "No projects or servers in this organisation yet.",
            )
        : h.div.class("flex flex-col gap-2").children(
            choices.length < FILTERED_FROM
              ? null
              : FilterField(h, {
                  label: "Filter projects or servers",
                  placeholder: "Filter projects or servers…",
                  value: query,
                  onUpdate: (next) => Message.UpdatedQuery({ query: next }),
                }),
            h.div
              .class("max-h-48 divide-y divide-border/50 overflow-y-auto rounded-lg border")
              .attrs({ role: "group", "aria-label": "Projects and servers" })
              .children(
                groups.length === 0
                  ? h.p
                      .class("px-3 py-4 text-center text-xs text-muted-foreground")
                      .children("No matching projects or servers.")
                  : groups.map(([group, items]) =>
                      h.div
                        .key(group)
                        .children(
                          h.div
                            .class(
                              "bg-muted/30 px-3 py-1.5 text-2xs font-medium text-muted-foreground",
                            )
                            .children(group),
                          h.ul
                            .class("divide-y divide-border/40")
                            .attr("aria-label", group)
                            .children(items.map(row)),
                        ),
                    ),
              ),
            loading
              ? h.p.class("text-xs text-muted-foreground").children("Loading servers…")
              : null,
            h.div
              .class(
                "flex min-h-6 items-center justify-between gap-2 text-xs text-muted-foreground pointer-coarse:min-h-11",
              )
              .children(
                h.span
                  .class("tabular-nums")
                  .attr("role", "status")
                  .children(
                    `${picked.length} of ${MAX_INVITE_SCOPES} selected${full ? " (limit reached)" : ""}`,
                  ),
                picked.length === 0
                  ? null
                  : Button(h, {
                      variant: "ghost",
                      size: "xs",
                      className: "text-muted-foreground",
                      disabled,
                      onPress: Message.ClickedClear(),
                      children: ["Clear"],
                    }),
              ),
            picked.length === 0
              ? h.p
                  .class(cn(PICKED, "grid place-items-center text-xs text-muted-foreground"))
                  .children(`Choose up to ${MAX_INVITE_SCOPES} projects or servers`)
              : h.ul
                  .class(
                    cn(
                      PICKED,
                      "flex flex-wrap content-start gap-1.5 overflow-y-auto pointer-coarse:gap-2",
                    ),
                  )
                  .attr("aria-label", "Selected scopes")
                  .children(
                    picked.map((scope) => {
                      const label = choices.find((each) => each.scope === scope)?.label ?? scope;
                      return h.li
                        .key(scope)
                        .class("max-w-full")
                        .children(
                          Badge(h, {
                            variant: "outline",
                            className: cn(
                              "h-auto max-w-full gap-1 py-0.5 pr-1 font-normal wrap-anywhere whitespace-normal",
                              denied.includes(scope) && "border-destructive/60 text-destructive",
                            ),
                          }).children(
                            Icon(h, scopeIcon(scope), "size-3"),
                            label,
                            PlainButton(h)
                              .class(
                                "touch-target relative inline-flex size-5 shrink-0 items-center justify-center rounded-sm text-muted-foreground focus-ring hover:bg-muted hover:text-foreground pointer-coarse:size-8",
                              )
                              .disabled(disabled)
                              .attrs({ "aria-label": `Remove ${label}` })
                              .on("click", Message.Toggled({ scope, on: false }))
                              .children(Icon(h, "close", "size-3")),
                          ),
                        );
                    }),
                  ),
          );
    return h.div.class("flex flex-col gap-2.5").children(
      h.div.class("flex flex-col gap-1.5").children(
        h.span.class(FIELD_LABEL).attr("aria-hidden", "true").children("Scope"),
        Pills(h, {
          key: "mode",
          label: "Scope",
          reveals: true,
          value: scopes === null ? "org" : "specific",
          items: [
            { value: "org", label: ENTIRE_ORGANISATION, disabled: entireDenied },
            { value: "specific", label: "Projects & servers" },
          ],
          disabled,
          onPick: (mode) => Message.PickedMode({ mode }),
        }),
      ),
      Glide(h, {
        children: [
          h.div.key(`${scopes === null}`).children(
            scopes === null
              ? h.p
                  .class("text-xs text-muted-foreground")
                  .children("Grants this role across the entire organisation.")
              : problem === null
                ? list
                : ProblemBanner(h, {
                    title: "Could not load projects and servers",
                    error: problem,
                    retry: { onPress: Message.ClickedRetry(), pending: loading },
                  }),
          ),
        ],
      }),
    );
  },
});
