import { Access, Ids, Permissions } from "@alloco/contract";
import * as DateTime from "effect/DateTime";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { Command, Component, UiSchema } from "effect/ui";
import { Html, HtmlCommand } from "effect/ui/html";
import { ToastProvider } from "effect/ui/kit";

import { CheckAccess } from "../api/sharedQueries.ts";
import { Badge } from "../ui/Badge.ts";
import { Button, buttonLook, PlainButton } from "../ui/Button.ts";
import { Callout, InlineCallout, ProblemBanner } from "../ui/Callout.ts";
import { cn } from "../ui/cn.ts";
import { CopyValue } from "../ui/CopyValue.ts";
import { Dialog, DialogCancel, type DialogParts } from "../ui/Dialog.ts";
import { FoldGlyph } from "../ui/Disclosure.ts";
import { Fold } from "../ui/Fold.ts";
import { Pills } from "../ui/FormRows.ts";
import { Icon } from "../ui/Icons.ts";
import { notice } from "../ui/notices.ts";
import { Problem, problemOf } from "../ui/problem.ts";
import { formatDate, ReadClock, RelativeTime } from "../ui/RelativeTime.ts";
import { SelectField } from "../ui/SelectField.ts";
import { FIELD_LABEL, TextField } from "../ui/TextField.ts";
import { ApprovePairing, DenyPairing, MintToken, UpdateToken } from "./accountCommands.ts";
import {
  ACCESS_KINDS,
  type AccessRow,
  EVERYWHERE,
  everywhereChecksOf,
  everywhereDrafts,
  giveCheck,
  grantsOfForm,
  inRow,
  isRegranted,
  offerChecksOf,
  offeredOn,
  offersEverywhere,
  permissionCheckOf,
  rowsOf,
  startChecksOf,
  startOf,
  statusOf,
  TokenAccessKind,
  tokenCheck,
  TokenForm,
  type TokenFormStatus,
  tokenOf,
  TokenRequest,
  wholeCheckOf,
} from "./agentTokenForm.ts";
import { type AccessAnswers, gateOf } from "./shared/accessGates.ts";
import { BUILT_IN_ROLES, roleOptions, roleSummaryOf } from "./shared/accessRoles.ts";
import { AccountOrgNodeClient } from "./shared/accountOrgNodeApi.ts";
import {
  GrantDirectory,
  permissionsOfRoleIn,
  roleNameOn,
  rolesOn,
} from "./shared/grantDirectory.ts";
import { NODE_SCOPE, placeLabel, scopeOptions } from "./shared/grantPlaces.ts";
import { LockedBecause, rowReason } from "./shared/LockedBecause.ts";
import { panelOrigin } from "./shared/panelOrigin.ts";
import { PermissionOutline } from "./shared/PermissionOutline.ts";
import {
  EXPIRIES,
  Expiry,
  expiresAtOf,
  filledWith,
  isBuiltInRole,
  keptOn,
  MAX_TOKEN_NAME,
  movedTo,
  refilledWith,
  type ShownScope,
  shownOf,
  topmostOf,
  withPermissions,
} from "./shared/tokenGrantDraft.ts";

const PermissionIds = Schema.Array(Access.Permission);

const AgentTokenDialogMessage = UiSchema.TaggedEnum({
  Opened: { request: TokenRequest },
  LearnedStart: {},
  LearnedTime: { now: Schema.DateTimeUtc },
  UpdatedName: { name: Schema.String },
  PickedExpiry: { expiry: Expiry },
  PickedKind: { kind: TokenAccessKind },
  PickedEverywhere: {},
  ClickedSplit: {},
  PickedScope: { row: Schema.String, scope: Access.Scope },
  AddedScope: { scope: Access.Scope },
  RemovedScope: { scope: Access.Scope },
  PickedRole: { row: Schema.String, role: Ids.RoleId },
  ToggledCustom: { row: Schema.String, open: Schema.Boolean },
  ChangedPermissions: { row: Schema.String, held: PermissionIds, along: PermissionIds },
  ClickedSave: {},
  ReadTime: { now: Schema.DateTimeUtc },
  ClickedDeny: {},
  SucceededMint: { secret: Schema.Redacted(Schema.String) },
  SucceededSave: {},
  SucceededPairing: { token: Access.AgentToken },
  SucceededDenial: {},
  FailedSave: { problem: Problem },
  ClickedClose: {},
});
const Message = AgentTokenDialogMessage;

const NameField = Html.ref("TokenName", "input");
type Message = typeof Message.Type;

const AgentTokenDialogEvents = UiSchema.TaggedEnum({
  Closed: {},
  Paired: { token: Access.AgentToken },
});

type H = Html.H<Message>;

const TONES = {
  hint: "text-foreground",
  denied: "text-destructive",
  quiet: "text-muted-foreground",
} as const satisfies Record<TokenFormStatus["tone"], string>;

const roleText = (directory: GrantDirectory, { scope, role, extras, permissions }: ShownScope) => {
  if (role === null) return permissions.size === 0 ? "No permissions yet" : "Custom permissions";
  const name = roleNameOn(directory, scope, role);
  const [first, ...rest] = extras;
  if (first === undefined) return name;
  const more = rest.length === 0 ? "" : ` +${rest.length}`;
  return `${name} + ${Permissions.labelOn(first, scope)}${more}`;
};

const MOST_NAMED = 3;

const listed = (names: ReadonlyArray<string>) => {
  const shown =
    names.length > MOST_NAMED + 1
      ? [...names.slice(0, MOST_NAMED), `${names.length - MOST_NAMED} more`]
      : names;
  return shown.length < 2
    ? shown.join("")
    : `${shown.slice(0, -1).join(", ")} and ${shown.at(-1) ?? ""}`;
};

const Allows = (h: H, { scope, role, rolePermissions, permissions, extras }: ShownScope) => {
  const summary = role === null ? null : roleSummaryOf(role, scope);
  const named =
    summary === null ? topmostOf(role === null ? permissions : (rolePermissions ?? [])) : [];
  const added = topmostOf(extras);
  const labels = [...named, ...added].map((id) => Permissions.labelOn(id, scope));
  const more = labels.length - MOST_NAMED;
  return [
    summary === null
      ? null
      : h.p.class("text-xs text-pretty text-muted-foreground").children(summary),
    labels.length === 0
      ? null
      : h.div.class("flex flex-wrap items-center gap-1 text-xs text-muted-foreground").children(
          summary === null ? null : h.span.children("Also"),
          [...labels.slice(0, MOST_NAMED), ...(more > 0 ? [`${more} more`] : [])].map((label) =>
            Badge(h, {
              variant: "outline",
              className: "h-auto max-w-full whitespace-normal wrap-anywhere",
            })
              .key(label)
              .children(label),
          ),
        ),
  ];
};

const everywhereText = (directory: GrantDirectory, form: TokenForm) => {
  const names = (drafts: TokenForm["drafts"]) =>
    listed(drafts.map(({ scope }) => placeLabel(directory.places, scope)));
  const missed = form.origin.filter(
    ({ scope }) =>
      !form.drafts.some(
        (draft) =>
          draft.scope === scope ||
          directory.places.find((place) => place.scope === draft.scope)?.within.includes(scope),
      ),
  );
  return `On ${names(form.drafts)}.${missed.length === 0 ? "" : ` Not on ${names(missed)}, where your own access is lower.`}`;
};

const roleNoteOf = (
  request: TokenRequest,
  form: TokenForm,
  directory: GrantDirectory,
  { scope, role, rolePermissions }: ShownScope,
) => {
  const was =
    request._tag === "Edit"
      ? (form.origin.find((draft) => draft.scope === scope)?.role ?? null)
      : null;
  if (role !== null) {
    if (rolePermissions !== undefined) return null;
    const name = roleNameOn(directory, scope, role);
    return was === role
      ? `${name} permissions are unavailable. The token keeps the role and any permissions you add here.`
      : `${name} permissions are unavailable.`;
  }
  if (was === null) return null;
  const name = roleNameOn(directory, scope, was);
  return isBuiltInRole(was)
    ? `No longer following ${name}.`
    : `Changes to ${name} no longer affect this scope.`;
};

interface FormView {
  readonly request: TokenRequest;
  readonly form: TokenForm;
  readonly directory: GrantDirectory;
  readonly offers: AccessAnswers;
  readonly everywhere: AccessAnswers;
  readonly now: DateTime.Utc | null;
  readonly saving: boolean;
  readonly problem: Problem | null;
}

const ScopeSelect = (h: H, view: FormView, row: AccessRow, alone: boolean) => {
  const { request, form, directory, saving } = view;
  const { scope } = row.shown;
  const taken = new Set(form.drafts.map((draft) => draft.scope));
  const everywhere = alone && offersEverywhere(request, form);
  return SelectField(h, {
    key: `scope-${row.key}`,
    props: {
      label: "Scope",
      labelLook: alone ? "quiet" : "hidden",
      value: form.everywhere ? EVERYWHERE : scope,
      placeholder: placeLabel(directory.places, scope),
      disabled: saving,
      options: [
        ...(everywhere ? [{ value: EVERYWHERE, label: "Everywhere you have access" }] : []),
        ...scopeOptions(
          directory.places,
          form.everywhere ? new Set() : new Set([...taken].filter((each) => each !== scope)),
        ),
      ],
    },
    onEmit: {
      Picked: ({ value }) => {
        if (value === EVERYWHERE) return Message.PickedEverywhere();
        const place = directory.places.find((each) => each.scope === value);
        return place === undefined
          ? undefined
          : Message.PickedScope({ row: row.key, scope: place.scope });
      },
    },
  });
};

const rolesFor = (view: FormView, { shown: { scope } }: AccessRow) =>
  view.form.everywhere
    ? BUILT_IN_ROLES.map((role) => ({
        role,
        allowed:
          (everywhereDrafts(view.directory, role.id, (check) => gateOf(view.everywhere, check))
            ?.length ?? 0) > 0,
      }))
    : rolesOn(view.directory, scope).map((role) => ({
        role,
        allowed: gateOf(view.offers, tokenCheck(view.request, [{ scope, roleId: role.id }]))
          .allowed,
      }));

const RoleSelect = (h: H, view: FormView, row: AccessRow, alone: boolean) => {
  const { directory } = view;
  const { shown } = row;
  const roles = rolesFor(view, row);
  const allowed = new Set<string>(roles.flatMap((each) => (each.allowed ? [each.role.id] : [])));
  const plain = shown.extras.length === 0 && roles.some(({ role }) => role.id === shown.role);
  return SelectField(h, {
    key: `role-${row.key}`,
    props: {
      label: alone ? "Role" : `Role on ${placeLabel(directory.places, shown.scope)}`,
      labelLook: alone ? "quiet" : "hidden",
      placeholder: roleText(directory, shown),
      value: plain ? shown.role : null,
      disabled: view.saving,
      options: roleOptions(
        roles.map(({ role }) => role),
        shown.scope === NODE_SCOPE ? "node" : "org",
      ).map((option) => ({ ...option, disabled: !allowed.has(option.value) })),
    },
    onEmit: {
      Picked: ({ value }) => {
        const found = roles.find(({ role }) => role.id === value);
        return found === undefined
          ? undefined
          : Message.PickedRole({ row: row.key, role: found.role.id });
      },
    },
  });
};

const CustomPermissions = (h: H, view: FormView, row: AccessRow) => {
  const { request, form, directory } = view;
  const { shown } = row;
  const label = form.everywhere
    ? "every scope of this token"
    : placeLabel(directory.places, shown.scope);
  const kept = keptOn(shown);
  const offered = offeredOn(shown.scope);
  const gates = new Map(
    offered.map((permission) => [
      permission,
      gateOf(view.offers, permissionCheckOf(request, row, permission)),
    ]),
  );
  const held =
    shown.role !== null && shown.rolePermissions === undefined
      ? Permissions.closed(shown.beside)
      : shown.permissions;
  return h.div.class("flex min-w-0 flex-col gap-2 pt-2").children(
    LockedBecause(h, {
      lead: "A token can only be given what you hold yourself.",
      gates: [...gates].flatMap(([id, gate]) => (kept.has(id) ? [] : [gate])),
      name: (at) => (at === NODE_SCOPE ? "on the node" : `on ${placeLabel(directory.places, at)}`),
    }),
    PermissionOutline(h, {
      key: `outline-${row.key}`,
      props: {
        label: `Permissions on ${label}`,
        held: [...held],
        along: [...shown.along],
        elsewhere: shown.role !== null,
        listed: offered,
        blocked: [...gates].flatMap(([id, gate]) => {
          const reason = kept.has(id) ? null : rowReason(gate);
          return reason === null ? [] : [{ id, reason }];
        }),
        scope: shown.scope,
        editable: true,
        disabled: view.saving,
      },
      onEmit: {
        Changed: (change) => Message.ChangedPermissions({ ...change, row: row.key }),
      },
    }),
  );
};

const AddScope = (h: H, { form, directory, saving }: FormView) => {
  const taken = new Set(form.drafts.map(({ scope }) => scope));
  const free = directory.places.some(({ scope }) => !taken.has(scope));
  return free
    ? SelectField(h, {
        key: "add-scope",
        props: {
          label: "Add scope",
          look: "quiet",
          className: "w-auto",
          align: "end",
          options: scopeOptions(directory.places, taken),
          value: null,
          placeholder: "Add a scope…",
          disabled: saving,
        },
        onEmit: {
          Picked: ({ value }) => {
            const place = directory.places.find(({ scope }) => scope === value);
            return place === undefined ? undefined : Message.AddedScope({ scope: place.scope });
          },
        },
      })
    : null;
};

const AccessRowView = (h: H, view: FormView, row: AccessRow, alone: boolean) => {
  const { request, form, directory, saving } = view;
  const { shown } = row;
  const label = placeLabel(directory.places, shown.scope);
  const note = roleNoteOf(request, form, directory, shown);
  return Fold(h, {
    key: row.key,
    open: form.customOpen && form.custom === row.key,
    onToggle: (open) => Message.ToggledCustom({ row: row.key, open }),
    root: h.div.class("flex min-w-0 flex-col not-first:border-t not-first:pt-3").attrs({
      role: "group",
      "aria-label": form.everywhere ? "Access everywhere" : `Access on ${label}`,
    }),
    head: (trigger) => [
      h.div
        .key("head")
        .class("flex min-w-0 flex-col gap-2")
        .children(
          h.div.class("flex items-center gap-2").children(
            h.div
              .class("grid min-w-0 flex-1 gap-x-4 gap-y-2 sm:grid-cols-2")
              .children(ScopeSelect(h, view, row, alone), RoleSelect(h, view, row, alone)),
            alone && request._tag !== "Edit"
              ? null
              : Button(h, {
                  variant: "ghost",
                  size: "icon-sm",
                  className: cn("touch-target relative", alone && "self-end sm:mb-0.5"),
                  label: `Remove ${label}`,
                  disabled: saving,
                  onPress: Message.RemovedScope({ scope: shown.scope }),
                  children: [Icon(h, "trash")],
                }),
          ),
          Allows(h, shown),
          form.everywhere
            ? h.p
                .class("text-xs text-pretty wrap-anywhere text-muted-foreground")
                .children(everywhereText(directory, form))
            : null,
          note === null
            ? null
            : h.p
                .class("flex items-start gap-1.5 text-xs text-pretty text-muted-foreground")
                .attr("role", "note")
                .children(Icon(h, "info", "mt-0.5 size-3.5"), note),
          h.div.class("flex flex-wrap items-center justify-between gap-2").children(
            trigger(
              PlainButton(h)
                .class(
                  buttonLook({
                    size: "sm",
                    variant: "ghost",
                    className: "group -ml-2.5 text-muted-foreground",
                  }),
                )
                .attr("data-slot", "button"),
            ).children("Custom permissions", FoldGlyph(h)),
            form.everywhere
              ? Button(h, {
                  size: "sm",
                  variant: "ghost",
                  className: "-mr-2.5 text-muted-foreground",
                  disabled: saving,
                  onPress: Message.ClickedSplit(),
                  children: ["Set each scope separately"],
                })
              : alone
                ? AddScope(h, view)
                : null,
          ),
        ),
    ],
    children: [form.custom === row.key ? CustomPermissions(h, view, row) : null],
  });
};

const emptyText = ({ request, form, directory }: FormView) => {
  if (request._tag === "Edit") return "This token has no permissions.";
  if (form.unsure)
    return "alloco couldn’t check your permissions. Reopen this dialog to retry, or add a scope yourself.";
  return directory.places.length === 0
    ? "You don’t have access to anything yet, so there is no role to give."
    : "You can’t give the Viewer role anywhere. Add a scope, then choose its permissions.";
};

const RoleAccess = (h: H, view: FormView) => {
  const rows = rowsOf(view.form, view.directory);
  const alone = rows.length === 1;
  return h.div.class("flex min-w-0 flex-col gap-3").children(
    rows.length === 0
      ? h.p.class("text-sm text-pretty text-muted-foreground").children(emptyText(view))
      : null,
    rows.map((row) => AccessRowView(h, view, row, alone)),
    alone ? null : h.div.class("flex justify-end").children(AddScope(h, view)),
  );
};

const AccountAccess = (h: H, until: DateTime.Utc | null) =>
  h.p
    .class("flex items-start gap-1.5 text-sm text-pretty")
    .attr("role", "note")
    .children(
      Icon(h, "alert", "mt-0.5 text-warning-foreground"),
      h.span.children(
        `Anyone with this token can do nearly everything you can until ${until === null ? "you revoke it" : formatDate(until)}. Invitations and permissions granted with it survive ${until === null ? "revocation" : "expiry"}.`,
      ),
    );

const TITLES = {
  Mint: () => "New token",
  Edit: ({ token }) => `Edit ${token.name}`,
  Pair: ({ preview }) => `Connect ${preview.name}?`,
} as const satisfies {
  readonly [K in TokenRequest["_tag"]]: (
    request: Extract<TokenRequest, { readonly _tag: K }>,
  ) => string;
};

const titleOf = (request: TokenRequest) => TokenRequest.match(request, TITLES);

const SAVES = { Mint: "Create token", Edit: "Save changes", Pair: "Approve" } as const;

const FormBody = (h: H, dialog: DialogParts, view: FormView) => {
  const { request, form, directory, saving } = view;
  const token = tokenOf(request);
  const until =
    token === null
      ? view.now === null
        ? null
        : expiresAtOf(form.expiry, view.now)
      : token.expiresAt;
  return h.div.class("flex flex-col gap-4").children(
    request._tag === "Pair"
      ? Callout(h, {
          tone: "warning",
          title: "Only approve a setup you started",
          children: [
            h.p.children(
              "Requested ",
              RelativeTime(h, { key: "requested", props: { at: request.preview.requestedAt } }),
              request.preview.address === null ? "" : ` from ${request.preview.address}`,
              ". The requesting agent receives this token.",
            ),
          ],
        })
      : null,
    h.div.class("flex flex-col gap-4 sm:flex-row sm:items-start").children(
      TextField(h, {
        key: "name",
        className: "min-w-0 flex-1",
        label: "Name",
        value: form.name,
        disabled: saving,
        onUpdate: (name) => Message.UpdatedName({ name }),
        decorate: (input) =>
          (token === null ? dialog.initialFocus(input) : input).ref(NameField).attrs({
            maxlength: `${MAX_TOKEN_NAME}`,
            placeholder: "laptop",
          }),
      }),
      h.div.class("flex flex-col gap-1.5").children(
        h.span.class(FIELD_LABEL).children("Expires"),
        token === null
          ? Pills(h, {
              key: "expiry",
              label: "Expires",
              value: form.expiry,
              items: EXPIRIES,
              disabled: saving,
              onPick: (value) => {
                const picked = EXPIRIES.find((each) => each.value === value);
                return Message.PickedExpiry({ expiry: picked?.value ?? form.expiry });
              },
            })
          : h.span
              .class("flex h-8 items-center text-sm")
              .children(
                token.expiresAt === null
                  ? "Never"
                  : RelativeTime(h, { key: "expires", props: { at: token.expiresAt } }),
              ),
      ),
    ),
    token === null && form.expiry === "never"
      ? InlineCallout(h, {
          tone: "warning",
          text: "This token stays active until you revoke it.",
        })
      : null,
    request._tag === "Mint"
      ? h.div.class("flex flex-col gap-1.5").children(
          h.span.class(FIELD_LABEL).children("Access"),
          Pills(h, {
            key: "kind",
            label: "Access",
            value: form.kind,
            items: ACCESS_KINDS,
            disabled: saving,
            onPick: (value) => {
              const picked = ACCESS_KINDS.find((each) => each.value === value);
              return Message.PickedKind({ kind: picked?.value ?? form.kind });
            },
          }),
        )
      : null,
    form.kind === "account" ? AccountAccess(h, until) : RoleAccess(h, view),
    directory.problem === null
      ? null
      : ProblemBanner(h, {
          title: "Could not load every place",
          error: directory.problem,
          raised: false,
        }),
    view.problem === null ? null : ProblemBanner(h, { error: view.problem }),
  );
};

const MintedBody = (h: H, secret: Redacted.Redacted) =>
  h.div.class("flex flex-col gap-3").children(
    h.p.class("text-sm").children("Copy it now. It is shown only once."),
    CopyValue(h, {
      key: "secret",
      props: { text: Redacted.value(secret), what: "Token", long: "wrap" },
    }),
    h.dl.class("flex flex-col gap-1 text-xs text-muted-foreground").children(
      h.dt("For MCP over HTTP, use this token at"),
      h.dd.children(
        CopyValue(h, {
          key: "address",
          props: { text: `${panelOrigin()}/v1/mcp`, what: "MCP address", long: "wrap" },
        }),
      ),
      h.dt.class("pt-1").children("For client settings, run"),
      h.dd.children(
        CopyValue(h, {
          key: "setup",
          props: {
            text: `alloco mcp setup --http --url ${panelOrigin()}`,
            what: "Setup command",
            long: "wrap",
          },
        }),
      ),
    ),
  );

const AgentTokenDialogNoDeps = Html.component({
  name: "AgentTokenDialog",
  props: Schema.Struct({
    request: Schema.NullOr(TokenRequest),
    directory: GrantDirectory,
  }),
  model: Schema.Struct({
    request: Schema.NullOr(TokenRequest),
    form: Schema.NullOr(TokenForm),
    now: Schema.NullOr(Schema.DateTimeUtc),
    saving: Schema.Boolean,
    secret: Schema.NullOr(Schema.Redacted(Schema.String)),
    problem: Schema.NullOr(Problem),
  }),
  message: Message,
  events: AgentTokenDialogEvents,
  restore: false,
  queries: {
    views: {
      query: CheckAccess,
      args: ({ props: { request, directory } }) =>
        request === null || directory.places.length === 0
          ? undefined
          : { checks: startChecksOf(directory) },
      onChange: () => Message.LearnedStart(),
    },
    offers: {
      query: CheckAccess,
      args: ({ props: { directory }, model: { request, form } }) => {
        if (request === null || form === null) return undefined;
        const checks = offerChecksOf(request, form, directory);
        return checks.length === 0 ? undefined : { checks };
      },
    },
    everywhere: {
      query: CheckAccess,
      args: ({ props: { directory }, model: { request, form } }) =>
        request === null || form === null || !offersEverywhere(request, form)
          ? undefined
          : { checks: everywhereChecksOf(directory) },
    },
    whole: {
      query: CheckAccess,
      args: ({ model: { request, form } }) =>
        request === null || form === null ? undefined : { checks: [wholeCheckOf(request, form)] },
    },
  },
}).make({
  init: () => ({
    request: null,
    form: null,
    now: null,
    saving: false,
    secret: null,
    problem: null,
  }),
  onPropsChange: ({ request, directory }, previous) =>
    request !== null && previous.request === null
      ? Message.Opened({ request })
      : directory === previous.directory
        ? undefined
        : Message.LearnedStart(),
  update: ($, message) => {
    const { directory } = $.props;
    const { request, form } = $.model;
    const start = (asked: TokenRequest) =>
      startOf(asked, directory, (check) => gateOf($.queries.views, check));
    const edit = (change: (form: TokenForm) => TokenForm) =>
      form === null || $.model.saving ? $.model : $.evolve({ form: change(form), problem: null });
    const editRow = (row: string, change: (shown: ShownScope) => TokenForm["drafts"][number]) =>
      edit((was) => ({
        ...was,
        drafts: was.drafts.map((draft) =>
          inRow(was, row)(draft) ? change(shownOf(draft, permissionsOfRoleIn(directory))) : draft,
        ),
      }));
    const everywhereAs = (role: Ids.RoleId | null) => {
      const drafts =
        role === null
          ? undefined
          : everywhereDrafts(directory, role, (check) => gateOf($.queries.everywhere, check));
      return drafts === undefined || drafts.length === 0 ? null : drafts;
    };
    const viewerFor = (scope: Access.Scope) => {
      const gate = gateOf($.queries.views, giveCheck(scope, Access.VIEWER_ROLE_ID));
      return scope === NODE_SCOPE && !gate.allowed
        ? Access.NODE_VIEWER_ROLE_ID
        : Access.VIEWER_ROLE_ID;
    };
    const failed = (error: unknown) => Message.FailedSave({ problem: problemOf(error) });
    return Message.match(message, {
      Opened: ({ request: asked }) =>
        $.set({
          request: asked,
          form: start(asked),
          now: null,
          saving: false,
          secret: null,
          problem: null,
        }).run(ReadClock.make().pipe(Command.map((now) => Message.LearnedTime({ now })))),
      LearnedStart: () => {
        const late = request === null || form !== null ? null : start(request);
        return late === null
          ? $.model
          : $.evolve({ form: late }).run(
              HtmlCommand.Focus.make({ ref: NameField }).pipe(Command.asNoop),
            );
      },
      LearnedTime: ({ now }) => $.evolve({ now }),
      UpdatedName: ({ name }) => edit((was) => ({ ...was, name: name.slice(0, MAX_TOKEN_NAME) })),
      PickedExpiry: ({ expiry }) => edit((was) => ({ ...was, expiry })),
      PickedKind: ({ kind }) => edit((was) => ({ ...was, kind })),
      PickedEverywhere: () =>
        edit((was) => ({
          ...was,
          everywhere: true,
          drafts: everywhereAs(was.drafts[0]?.role ?? null) ?? was.origin,
          custom: null,
        })),
      ClickedSplit: () => edit((was) => ({ ...was, everywhere: false, custom: null })),
      PickedScope: ({ row, scope }) =>
        edit((was) => {
          const from = was.everywhere ? rowsOf(was, directory)[0]?.shown : undefined;
          const move = (draft: TokenForm["drafts"][number]) => {
            const listed = rolesOn(directory, scope).some(({ id }) => id === draft.role);
            const role = draft.role === null || listed ? draft.role : viewerFor(scope);
            const origin = was.origin.find((each) => each.scope === scope);
            return movedTo(draft, request?._tag === "Edit" ? origin : undefined, scope, role);
          };
          return {
            ...was,
            everywhere: false,
            drafts:
              from === undefined
                ? was.drafts.map((draft) => (draft.scope === row ? move(draft) : draft))
                : [move(from)],
            custom: was.custom === row ? scope : was.custom,
          };
        }),
      AddedScope: ({ scope }) =>
        edit((was) => ({
          ...was,
          drafts: [...was.drafts, filledWith(scope, viewerFor(scope))],
        })),
      RemovedScope: ({ scope }) =>
        edit((was) => ({ ...was, drafts: was.drafts.filter((draft) => draft.scope !== scope) })),
      PickedRole: ({ row, role }) => {
        if (form?.everywhere !== true) return editRow(row, (shown) => refilledWith(shown, role));
        const drafts = everywhereAs(role);
        return drafts === null ? $.model : edit((was) => ({ ...was, drafts }));
      },
      ToggledCustom: ({ row, open }) =>
        form === null ? $.model : $.evolve({ form: { ...form, custom: row, customOpen: open } }),
      ChangedPermissions: ({ row, held: next, along }) =>
        editRow(row, (shown) => withPermissions(shown, new Set(next), new Set(along))),
      ClickedSave: () => {
        if (request === null || form === null || $.model.saving) return $.model;
        const whole = gateOf($.queries.whole, wholeCheckOf(request, form));
        if (!statusOf(request, form, directory, whole).ready) return $.model;
        return $.evolve({ saving: true, problem: null }).run(
          ReadClock.make().pipe(Command.map((now) => Message.ReadTime({ now }))),
        );
      },
      ReadTime: ({ now }) => {
        if (request === null || form === null) return $.model;
        const name = form.name.trim();
        const grants = grantsOfForm(form);
        const expiresAt = expiresAtOf(form.expiry, now);
        return TokenRequest.match(request, {
          Mint: () =>
            $.run(
              MintToken.make({
                payload: {
                  name,
                  grants,
                  expiresAt,
                  ...(form.kind === "account" ? { followsOwner: true } : {}),
                },
              }).pipe(
                Command.match({
                  onSuccess: ({ secret }) =>
                    Message.SucceededMint({ secret: Redacted.make(secret) }),
                  onFailure: failed,
                }),
              ),
            ),
          Edit: ({ token }) =>
            $.run(
              UpdateToken.make({
                params: { tokenId: token.id },
                payload: {
                  ...(name === token.name ? {} : { name }),
                  ...(isRegranted(form) ? { grants } : {}),
                },
              }).pipe(
                Command.match({
                  onSuccess: () => Message.SucceededSave(),
                  onFailure: failed,
                }),
              ),
            ),
          Pair: ({ code }) =>
            $.run(
              ApprovePairing.make({ payload: { code, token: { name, grants, expiresAt } } }).pipe(
                Command.match({
                  onSuccess: (token) => Message.SucceededPairing({ token }),
                  onFailure: failed,
                }),
              ),
            ),
        });
      },
      ClickedDeny: () =>
        request?._tag === "Pair" && !$.model.saving
          ? $.evolve({ saving: true, problem: null }).run(
              DenyPairing.make({ payload: { code: request.code } }).pipe(
                Command.match({
                  onSuccess: () => Message.SucceededDenial(),
                  onFailure: failed,
                }),
              ),
            )
          : $.model,
      SucceededMint: ({ secret }) => $.evolve({ saving: false, secret }),
      SucceededSave: () =>
        $.evolve({ saving: false })
          .send(ToastProvider, notice("success", "Token saved"))
          .emit(AgentTokenDialogEvents.Closed()),
      SucceededPairing: ({ token }) =>
        $.evolve({ saving: false }).emit(AgentTokenDialogEvents.Paired({ token })),
      SucceededDenial: () => $.evolve({ saving: false }).emit(AgentTokenDialogEvents.Closed()),
      FailedSave: ({ problem }) => $.evolve({ saving: false, problem }),
      ClickedClose: () => $.emit(AgentTokenDialogEvents.Closed()),
    });
  },
  view: (h, model) => {
    const { request, form, saving, secret } = model;
    const { directory } = h.props;
    const status =
      request === null || form === null
        ? null
        : statusOf(request, form, directory, gateOf(h.queries.whole, wholeCheckOf(request, form)));
    return Dialog(h, {
      key: "token",
      open: h.props.request !== null,
      title: secret !== null ? "Token created" : request === null ? "Token" : titleOf(request),
      dismissible: !saving && secret === null,
      onClose: Message.ClickedClose(),
      body: (dialog) => [
        secret !== null
          ? MintedBody(h, secret)
          : request === null || form === null
            ? h.p
                .class("text-sm text-muted-foreground")
                .attr("role", "status")
                .children("Loading permissions…")
            : FormBody(h, dialog, {
                request,
                form,
                directory,
                offers: h.queries.offers,
                everywhere: h.queries.everywhere,
                now: model.now,
                saving,
                problem: model.problem,
              }),
      ],
      footer: (dialog) =>
        secret !== null
          ? [
              Button(h, {
                variant: "default",
                onPress: Message.ClickedClose(),
                children: ["Done"],
              }),
            ]
          : [
              status === null
                ? null
                : h.div
                    .class("mr-auto flex min-w-0 flex-col gap-0.5 text-xs phone:basis-full")
                    .children(
                      h.span
                        .class("hidden items-center gap-1.5 text-muted-foreground sm:flex")
                        .children(
                          Icon(h, "shield", "size-3.5 shrink-0"),
                          "Bounded by your own access.",
                        ),
                      h.span
                        .class("wrap-anywhere sm:pl-5", TONES[status.tone])
                        .attr("role", "status")
                        .children(status.text),
                    ),
              request?._tag === "Pair"
                ? Button(h, {
                    variant: "ghost",
                    disabled: saving,
                    onPress: Message.ClickedDeny(),
                    children: ["Deny"],
                  })
                : DialogCancel(h, dialog, { disabled: saving }),
              Button(h, {
                variant: "default",
                loading: saving,
                disabled: status?.ready !== true,
                onPress: Message.ClickedSave(),
                children: [request === null ? "Save" : SAVES[request._tag]],
              }),
            ],
    });
  },
});

export const AgentTokenDialog = AgentTokenDialogNoDeps.pipe(
  Component.provide(
    Layer.mergeAll(
      MintToken.layerLasting,
      UpdateToken.layerLasting,
      ApprovePairing.layerLasting,
      DenyPairing.layerLasting,
      CheckAccess.layerLive,
    ).pipe(Layer.provide(AccountOrgNodeClient.layer)),
  ),
);
