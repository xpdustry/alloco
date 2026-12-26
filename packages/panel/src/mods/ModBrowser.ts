import { Ids, Mods } from "@alloco/contract";
import * as Effect from "effect/Effect";
import { AsyncResult } from "effect/reactivity";
import * as Schema from "effect/Schema";
import { Command, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { RetryReads } from "../api/refetch.ts";
import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import { Badge } from "../ui/Badge.ts";
import { Button } from "../ui/Button.ts";
import { ProblemBanner } from "../ui/Callout.ts";
import { Dialog } from "../ui/Dialog.ts";
import { FilterField } from "../ui/FilterField.ts";
import { Icon } from "../ui/Icons.ts";
import { Problem } from "../ui/problem.ts";
import { ModIcon } from "./ModIcon.ts";
import { iconOf, SearchMods } from "./modsApi.ts";

const Message = UiSchema.TaggedEnum({
  Opened: {},
  UpdatedQuery: { query: Schema.String },
  Paused: { query: Schema.String },
  PressedEnter: {},
  ClickedInstall: { repo: Mods.ModRepo, name: Schema.String },
  ClickedRetry: {},
  Closed: {},
});

const Events = UiSchema.TaggedEnum({
  Closed: {},
  Install: { repo: Mods.ModRepo, name: Schema.String },
});

const Pause = Command.make("PauseTyping", { args: { query: Schema.String } }, ({ query }) =>
  Effect.as(Effect.sleep("350 millis"), Message.Paused({ query })),
);

const stars = (count: number) =>
  count >= 1000 ? `${(count / 1000).toFixed(count >= 10_000 ? 0 : 1)}k` : `${count}`;

export const ModBrowser = Html.component({
  name: "ModBrowser",
  props: Schema.Struct({
    open: Schema.Boolean,
    unitId: Ids.UnitId,
    installed: Schema.Array(Schema.String),
    pending: Schema.Array(Schema.String),
    canInstall: Schema.Boolean,
    /** Why the last install was refused. */
    problem: Schema.NullOr(Problem),
  }),
  model: Schema.Struct({ query: Schema.String, searched: Schema.String }),
  message: Message,
  events: Events,
  queries: {
    catalog: {
      query: SearchMods,
      args: ({ props, model }) =>
        props.open
          ? { params: { unitId: props.unitId }, query: { query: model.searched.trim() } }
          : undefined,
    },
  },
}).make({
  init: () => ({ query: "", searched: "" }),
  onPropsChange: (props, previous) => (props.open && !previous.open ? Message.Opened() : undefined),
  update: {
    Opened: ($) => $.evolve({ query: "", searched: "" }),
    UpdatedQuery: ($, { query }) => $.evolve({ query }).run(Pause.make({ query })),
    Paused: ($, { query }) => (query === $.model.query ? $.evolve({ searched: query }) : $.model),
    PressedEnter: ($) => $.evolve({ searched: $.model.query }),
    ClickedInstall: ($, { repo, name }) => $.emit(Events.Install({ repo, name })),
    ClickedRetry: ($) => $.run(RetryReads.make().pipe(Command.asNoop)),
    Closed: ($) => $.emit(Events.Closed()),
  },
  view: (h, model) => {
    const { open, unitId, installed, pending, canInstall, problem } = h.props;
    const result = h.queries.catalog;
    const catalog = retainedQueryValue(result);
    const loading = catalog === null && !AsyncResult.isFailure(result);
    const searching = model.query !== model.searched || (result.waiting && catalog !== null);
    const searched = model.searched.trim();
    return Dialog(h, {
      key: "browse",
      open,
      search: true,
      title: "Browse mods",
      description:
        "From the Mindustry mod list on GitHub. Players need the same content mods to join. Mods made for a player's own game can stop a server from starting.",
      onClose: Message.Closed(),
      body: (dialog) => [
        h.div.class("shrink-0 px-4 pt-1 pb-3").children(
          FilterField(h, {
            label: "Search mods",
            placeholder: "Name, author or description",
            value: model.query,
            large: true,
            onUpdate: (query) => Message.UpdatedQuery({ query }),
            onEnter: Message.PressedEnter(),
            decorate: (input) => dialog.initialFocus(input),
          }),
        ),
        h.div
          .class("min-h-0 flex-1 overflow-y-auto overscroll-contain border-t")
          .attr("aria-busy", searching || loading ? "true" : "false")
          .children(
            problem === null
              ? null
              : h.div
                  .class("m-3")
                  .children(ProblemBanner(h, { title: "That did not work", error: problem })),
            AsyncResult.isFailure(result)
              ? h.div.class("m-3").children(
                  ProblemBanner(h, {
                    title: "Could not read the mod list",
                    error: result.cause,
                    retry: { onPress: Message.ClickedRetry(), pending: result.waiting },
                  }),
                )
              : null,
            h.ul
              .class("divide-y", searching && "opacity-60")
              .attr("aria-label", "Results")
              .children(
                (catalog?.mods ?? []).map((mod) => {
                  const has = installed.includes(mod.repo.toLowerCase());
                  const busy = pending.includes(mod.repo);
                  return h.li
                    .key(mod.repo)
                    .class("flex items-start gap-3 px-4 py-3")
                    .attr("data-repo", mod.repo)
                    .children(
                      ModIcon(h, mod.icon ? iconOf(unitId, mod.repo) : null),
                      h.div.class("min-w-0 flex-1").children(
                        h.div
                          .class("flex flex-wrap items-baseline gap-x-2")
                          .children(
                            h.span.class("min-w-0 font-medium wrap-anywhere").children(mod.name),
                            mod.version === null
                              ? null
                              : h.span
                                  .class("text-xs text-muted-foreground tabular-nums wrap-anywhere")
                                  .children(mod.version),
                          ),
                        h.div
                          .class("mt-0.5 flex items-center gap-2 text-xs text-muted-foreground")
                          .children(
                            h.span.class("truncate").children(mod.author ?? mod.repo),
                            h.span
                              .class("flex shrink-0 items-center gap-0.5 tabular-nums")
                              .attr("aria-label", `${mod.stars} stars`)
                              .children(Icon(h, "star", "size-3"), stars(mod.stars)),
                            mod.fit === "too_new"
                              ? Badge(h, { variant: "warning", size: "sm" }).children(
                                  `Needs build ${mod.minGameVersion ?? "?"}`,
                                )
                              : null,
                          ),
                        mod.description === ""
                          ? null
                          : h.p
                              .class("mt-1 line-clamp-2 text-sm text-muted-foreground")
                              .children(mod.description),
                      ),
                      !canInstall
                        ? null
                        : Button(h, {
                            size: "sm",
                            variant: has ? "ghost" : "outline",
                            loading: busy,
                            disabled: has || busy,
                            label: has ? `${mod.name} is installed` : `Install ${mod.name}`,
                            onPress: Message.ClickedInstall({ repo: mod.repo, name: mod.name }),
                            children: has
                              ? [Icon(h, "check"), "Installed"]
                              : [Icon(h, "download"), "Install"],
                          }),
                    );
                }),
              ),
            loading || catalog?.mods.length === 0
              ? h.p
                  .class("p-6 text-center text-muted-foreground")
                  .attr("role", "status")
                  .children(
                    loading
                      ? "Loading mods…"
                      : searched === ""
                        ? "No mods found"
                        : `No mods match “${searched}”`,
                  )
              : null,
          ),
      ],
    });
  },
});
