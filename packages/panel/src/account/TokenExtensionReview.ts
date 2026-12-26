import { Access, Permissions } from "@alloco/contract";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import { Command, Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { ToastProvider } from "effect/ui/kit";

import { RetryReads } from "../api/refetch.ts";
import { CheckAccess } from "../api/sharedQueries.ts";
import { Badge } from "../ui/Badge.ts";
import { Button } from "../ui/Button.ts";
import { ProblemBanner } from "../ui/Callout.ts";
import { cn } from "../ui/cn.ts";
import { Disclosure } from "../ui/Disclosure.ts";
import { plural } from "../ui/format.ts";
import { CheckboxControl, WideRow } from "../ui/FormRows.ts";
import { Icon } from "../ui/Icons.ts";
import { notice } from "../ui/notices.ts";
import { Problem, problemOf } from "../ui/problem.ts";
import { formatDate } from "../ui/RelativeTime.ts";
import { UnsavedGuard } from "../ui/UnsavedGuard.ts";
import { Viewport } from "../ui/Viewport.ts";
import { UpdateToken } from "./accountCommands.ts";
import { type AccessAnswers, gateOf } from "./shared/accessGates.ts";
import { AccountOrgNodeClient } from "./shared/accountOrgNodeApi.ts";
import { GrantDirectory, isPlaced, permissionsOfRoleIn } from "./shared/grantDirectory.ts";
import { placeLabel, sortGrants } from "./shared/grantPlaces.ts";
import { GrantList } from "./shared/GrantSummary.ts";
import { TitledGroup } from "./shared/TitledGroup.ts";
import {
  type Bringer,
  changesOf,
  comingWith,
  grantsAfter,
  groundOf,
  placeOf,
  repicked,
  type Row,
  rowsOf,
  slotOf,
} from "./shared/tokenExtensionRows.ts";

const Addition = Schema.Struct({ permission: Access.Permission, scope: Access.Scope });

const Slots = Schema.ReadonlySet(Schema.String);

const TokenExtensionMessage = UiSchema.TaggedEnum({
  Picked: { slot: Schema.String, on: Schema.Boolean },
  ToggledGroup: { fold: Schema.String, open: Schema.Boolean },
  ClickedAdd: {},
  SucceededAdd: {},
  FailedAdd: { problem: Problem },
  ClickedCancel: {},
  ClickedRetry: {},
});
const Message = TokenExtensionMessage;
type Message = typeof Message.Type;

const TokenExtensionEvents = UiSchema.TaggedEnum({ Finished: {} });

const Props = Schema.Struct({
  token: Access.AgentToken,
  owner: Schema.String,
  add: Schema.Array(Addition),
  reason: Schema.NullOr(Schema.String),
  directory: GrantDirectory,
});
type Props = typeof Props.Type;

const changesIn = ({ token, add, directory }: Props) => {
  const ground = groundOf(token.grants, permissionsOfRoleIn(directory), (scope) =>
    placeOf(directory.places, scope),
  );
  return { ground, changes: changesOf(ground, add) };
};

const checkOf = (token: Access.AgentToken, addition: typeof Addition.Type): Access.Check => ({
  action: "token.update",
  targets: { resource: token.id, grants: [addition] },
});

const checksOf = (props: Props) =>
  changesIn(props)
    .changes.filter(({ state }) => state !== "held")
    .map(({ addition }) => checkOf(props.token, addition));

const reviewOf = (props: Props, answers: AccessAnswers, unpicked: ReadonlySet<string>) => {
  const { token, directory } = props;
  const { ground, changes } = changesIn(props);
  const placed = changes.every(({ addition }) => isPlaced(directory, addition.scope));
  const rows = rowsOf(
    ground,
    changes,
    ({ addition, state }) => {
      if (!placed) return "checking";
      if (state === "held") return "held";
      if (state === "unknown" && directory.rolesLoading) return "checking";
      const gate = gateOf(answers, checkOf(token, addition));
      if (gate.allowed) return "add";
      return gate.state === "denied" ? "above" : "checking";
    },
    unpicked,
  );
  return {
    ground,
    placed,
    rows,
    picked: rows.filter((row) => row.kind === "add" && row.picked).length,
    checking: rows.some(({ kind }) => kind === "checking"),
  };
};

const rank = (row: Row) => Permissions.PERMISSION_IDS.indexOf(row.change.addition.permission);

const groupOf = (row: Row) => Permissions.permissionOf(row.change.addition.permission).group;

const laidOut = (directory: GrantDirectory, rows: ReadonlyArray<Row>) => {
  const scopes = new Set(
    sortGrants(
      directory.places,
      rows.map(({ change }) => ({ scope: change.addition.scope })),
    ).map(({ scope }) => scope),
  );
  return [...scopes].map((scope) => ({
    scope,
    label: isPlaced(directory, scope)
      ? placeLabel(directory.places, scope)
      : scope.slice(scope.indexOf(":") + 1),
    groups: Permissions.GROUPS.flatMap(({ id, label }) => {
      const inGroup = rows
        .filter((row) => row.change.addition.scope === scope && groupOf(row) === id)
        .toSorted((a, b) => rank(a) - rank(b));
      return inGroup.length === 0 ? [] : [{ id, label, rows: inGroup }];
    }),
  }));
};

const LONG = 6;

const warns = (row: Row) => Permissions.permissionOf(row.change.addition.permission).warns !== null;

type H = Html.H<Message>;

const quoted = (id: Permissions.PermissionId, scope: string) =>
  `“${Permissions.labelOn(id, scope)}”`;

const bringerText = (directory: GrantDirectory, { change, from }: Bringer) => {
  const { permission, scope } = change.addition;
  const what = quoted(permission, scope);
  return from === "here"
    ? `Comes with ${what} here`
    : `Comes with ${what} on ${placeLabel(directory.places, scope)}`;
};

const ChangeRow = (
  h: H,
  options: {
    readonly row: Row;
    readonly place: string;
    readonly directory: GrantDirectory;
    readonly saving: boolean;
  },
) => {
  const { row, place, directory, saving } = options;
  const { addition, state } = row.change;
  const slot = slotOf(addition);
  const label = Permissions.labelOn(addition.permission, addition.scope);
  const by = row.kind === "add" ? row.by : null;
  const brings = comingWith(row);
  const warning = Permissions.permissionOf(addition.permission).warns;
  return h.li
    .key(slot)
    .class(
      "flex items-start gap-3 px-4 py-2.5 pointer-coarse:min-h-11",
      row.kind === "add" && !row.picked && "opacity-60",
    )
    .children(
      h.span.class("mt-0.5 inline-flex").children(
        CheckboxControl(h, {
          key: slot,
          label: `${label} on ${place}`,
          checked: row.kind === "add" ? row.picked : row.kind === "held",
          disabled: saving || row.kind !== "add" || by !== null,
          describedBy: h.id(`${slot}-notes`),
          onToggle: (on) => Message.Picked({ slot, on }),
        }),
      ),
      h.div.class("flex min-w-0 flex-1 flex-col gap-1").children(
        h.div
          .class("flex flex-wrap items-center justify-between gap-x-3 gap-y-1")
          .children(
            h.span
              .class(
                "min-w-0 text-sm font-medium",
                (row.kind === "held" || row.kind === "above") && "opacity-60",
              )
              .children(label),
            row.kind === "held"
              ? Badge(h, { variant: "secondary" }).children(Icon(h, "check"), "Already granted")
              : row.kind === "above"
                ? Badge(h, { variant: "secondary" }).children(Icon(h, "lock"), "Above your access")
                : null,
          ),
        h.div
          .id(h.id(`${slot}-notes`))
          .class("flex flex-col gap-1 text-xs text-muted-foreground empty:hidden")
          .children(
            by === null
              ? null
              : h.span
                  .class("flex items-center gap-1")
                  .children(Icon(h, "lock", "size-3"), bringerText(directory, by)),
            brings.length === 0
              ? null
              : h.span.children(
                  `Comes with ${brings.map((id) => quoted(id, addition.scope)).join(" and ")}`,
                ),
            row.kind === "add" && warning !== null
              ? h.span.class("text-warning-foreground").children(warning)
              : null,
            row.kind === "add" && state === "unknown"
              ? h.span.children("The token's role here may already give this.")
              : null,
            row.kind === "above"
              ? h.span.children("Your account does not have this permission.")
              : null,
          ),
      ),
    );
};

const NoteFromLink = (h: H, reason: string) =>
  h.figure
    .class("flex flex-col gap-1.5 rounded-md border border-dashed border-border px-3 py-2.5")
    .children(
      h.figcaption
        .class("flex flex-wrap items-center gap-2 text-xs text-muted-foreground")
        .children(
          Icon(h, "link", "size-3.5"),
          "Note from link",
          h.span
            .class("rounded border border-border px-1.5 text-2xs")
            .children("Not written by Alloco"),
        ),
      h.blockquote
        .class("font-mono text-xs break-words whitespace-pre-wrap text-foreground/90")
        .children(`“${reason}”`),
    );

const TokenExtensionReviewNoDeps = Html.component({
  name: "TokenExtensionReview",
  props: Props,
  model: Schema.Struct({
    unpicked: Slots,
    chosen: Slots,
    folds: Schema.Record(Schema.String, Schema.Boolean),
    saving: Schema.Boolean,
    problem: Schema.NullOr(Problem),
  }),
  message: Message,
  events: TokenExtensionEvents,
  reads: { viewport: Viewport },
  queries: {
    gates: {
      query: CheckAccess,
      args: ({ props }) => {
        const checks = checksOf(props);
        return checks.length === 0 ? undefined : { checks };
      },
    },
  },
}).make({
  init: () => ({
    unpicked: new Set<string>(),
    chosen: new Set<string>(),
    folds: {},
    saving: false,
    problem: null,
  }),
  update: {
    Picked: ($, { slot, on }) => {
      const { unpicked, chosen, saving } = $.model;
      const { ground, rows } = reviewOf($.props, $.queries.gates, unpicked);
      const row = rows.find(({ change }) => slotOf(change.addition) === slot);
      if (saving || row === undefined) return $.model;
      return $.evolve({ ...repicked(ground, rows, { unpicked, chosen }, row.change, on) });
    },
    ToggledGroup: ($, { fold, open }) =>
      $.evolve({ folds: (folds) => ({ ...folds, [fold]: open }) }),
    ClickedAdd: ($) => {
      const { rows, picked, checking } = reviewOf($.props, $.queries.gates, $.model.unpicked);
      if ($.model.saving || checking || picked === 0) return $.model;
      const { token } = $.props;
      return $.evolve({ saving: true, problem: null }).run(
        UpdateToken.make({
          params: { tokenId: token.id },
          payload: { grants: grantsAfter(token.grants, rows) },
        }).pipe(
          Command.match({
            onSuccess: () => Message.SucceededAdd(),
            onFailure: (error) => Message.FailedAdd({ problem: problemOf(error) }),
          }),
        ),
      );
    },
    SucceededAdd: ($) =>
      $.evolve({ saving: false, unpicked: new Set<string>() })
        .send(ToastProvider, notice("success", `Updated ${$.props.token.name}`))
        .emit(TokenExtensionEvents.Finished()),
    FailedAdd: ($, { problem }) => $.evolve({ saving: false, problem }),
    ClickedCancel: ($) => $.emit(TokenExtensionEvents.Finished()),
    ClickedRetry: ($) => $.run(RetryReads.make().pipe(Command.asNoop)),
  },
  view: (h, model) => {
    const { token, owner, reason, directory } = h.props;
    const { saving, folds, problem } = model;
    const { rows, picked, checking, placed } = reviewOf(h.props, h.queries.gates, model.unpicked);
    const retry = { onPress: Message.ClickedRetry(), pending: h.queries.gates.waiting };
    const failedChecks = checksOf(h.props).some(
      (check) => gateOf(h.queries.gates, check).state === "failed",
    );
    const phone = h.reads.viewport.shell === "phone";
    return h.div.class("contents").children(
      TitledGroup(h, {
        id: h.id("extension"),
        icon: "key",
        title: `Add permissions to ${token.name}?`,
        description: `Owner ${owner}. Expires ${
          token.expiresAt === null ? "never" : formatDate(token.expiresAt)
        }.`,
        children: [
          WideRow(h, {
            className: "border-b",
            children: [
              reason === null || Str.isEmpty(reason) ? null : NoteFromLink(h, reason),
              placed || directory.problem === null
                ? null
                : ProblemBanner(h, {
                    title: "Could not load where these places sit",
                    error: directory.problem,
                    retry,
                  }),
              failedChecks
                ? ProblemBanner(h, {
                    title: "Could not check what you can give",
                    error: "Nothing can be picked until it is checked.",
                    retry,
                  })
                : null,
            ],
          }),
          h.section.attr("aria-label", "Requested changes").children(
            laidOut(directory, rows).map(({ scope, label, groups }) =>
              h.div
                .key(scope)
                .class("not-first:border-t")
                .attr("data-place", label)
                .children(
                  h.h3
                    .class("bg-muted/40 px-4 py-2 text-xs font-medium wrap-anywhere")
                    .children(label),
                  h.div.children(
                    groups.map((group) => {
                      const fold = `${scope}/${group.id}`;
                      const startsFolded =
                        phone && rows.length > LONG && groups.length > 1 && !group.rows.some(warns);
                      const ticked = group.rows.filter(
                        (row) => row.kind === "add" && row.picked,
                      ).length;
                      return h.div
                        .key(group.id)
                        .class("border-t border-border/60")
                        .children(
                          Disclosure(h, {
                            key: fold,
                            open: folds[fold] ?? !startsFolded,
                            onToggle: (open) => Message.ToggledGroup({ fold, open }),
                            summary: [
                              h.span
                                .class("flex items-center gap-2 text-xs text-muted-foreground")
                                .children(
                                  h.span.class("min-w-0 flex-1 truncate").children(group.label),
                                  h.span
                                    .class("tabular-nums")
                                    .children(`${ticked} of ${group.rows.length} picked`),
                                ),
                            ],
                            children: [
                              h.ul
                                .class("divide-y divide-border/60 border-t border-border/60")
                                .attr("aria-label", group.label)
                                .children(
                                  group.rows.map((row) =>
                                    ChangeRow(h, { row, place: label, directory, saving }),
                                  ),
                                ),
                            ],
                          }),
                        );
                    }),
                  ),
                ),
            ),
          ),
          h.footer.class("flex flex-col gap-3 border-t px-4 py-3.5").children(
            problem === null ? null : ProblemBanner(h, { error: problem }),
            h.div
              .class(
                "flex flex-wrap items-center justify-end gap-x-2 gap-y-3 phone:[&>button]:grow",
              )
              .children(
                h.p
                  .class(cn("mr-auto text-xs text-muted-foreground tabular-nums phone:basis-full"))
                  .attr("role", "status")
                  .children(`${picked} selected. Bounded by your own access.`),
                Button(h, {
                  variant: "ghost",
                  disabled: saving,
                  onPress: Message.ClickedCancel(),
                  children: ["Cancel"],
                }),
                Button(h, {
                  variant: "default",
                  loading: saving,
                  disabled: picked === 0 || checking,
                  onPress: Message.ClickedAdd(),
                  children: [
                    picked === 0 ? "Add permissions" : `Add ${plural(picked, "permission")}`,
                  ],
                }),
              ),
          ),
        ],
      }),
      TitledGroup(h, {
        id: h.id("current"),
        icon: "shieldCheck",
        title: "Current permissions",
        children: [WideRow(h, { children: [GrantList(h, directory, token)] })],
      }),
      UnsavedGuard(h, {
        key: "guard",
        props: {
          unsaved: model.unpicked.size > 0 || saving ? "this permission request" : null,
          saving,
        },
      }),
    );
  },
});

export const TokenExtensionReview = TokenExtensionReviewNoDeps.pipe(
  Component.provide(
    Layer.mergeAll(UpdateToken.layerLasting, CheckAccess.layerLive).pipe(
      Layer.provide(AccountOrgNodeClient.layer),
    ),
  ),
);
