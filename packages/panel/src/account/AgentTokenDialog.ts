import { Access, Permissions } from "@alloco/contract";
import * as DateTime from "effect/DateTime";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { Command, Component, UiSchema } from "effect/ui";
import { Html, HtmlCommand } from "effect/ui/html";
import { ToastProvider } from "effect/ui/kit";

import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import { GetMe } from "../api/session.ts";
import { CheckAccess } from "../api/sharedQueries.ts";
import { Button, PlainButton } from "../ui/Button.ts";
import { Callout, InlineCallout, ProblemBanner } from "../ui/Callout.ts";
import { CopyValue } from "../ui/CopyValue.ts";
import { Dialog, DialogCancel, type DialogParts } from "../ui/Dialog.ts";
import { Pills } from "../ui/FormRows.ts";
import { Icon } from "../ui/Icons.ts";
import { notice } from "../ui/notices.ts";
import { Problem, problemOf } from "../ui/problem.ts";
import { formatDate, ReadClock, RelativeTime } from "../ui/RelativeTime.ts";
import { SelectField } from "../ui/SelectField.ts";
import { TextField } from "../ui/TextField.ts";
import { ApprovePairing, DenyPairing, MintToken, UpdateToken } from "./accountCommands.ts";
import {
  ACCESS_KINDS,
  grantsOfForm,
  isRegranted,
  nodeReadGrant,
  offerChecksOf,
  offeredOn,
  pickedDraftOf,
  shownDraftsOf,
  startOf,
  statusOf,
  TokenAccessKind,
  tokenCheck,
  TokenForm,
  type TokenFormStatus,
  tokenOf,
  TokenRequest,
  viewCheckOf,
  wholeCheckOf,
} from "./agentTokenForm.ts";
import { type AccessAnswers, gateOf } from "./shared/accessGates.ts";
import { AccountOrgNodeClient } from "./shared/accountOrgNodeApi.ts";
import {
  GrantDirectory,
  permissionsOfRoleIn,
  roleNameOn,
  rolesOn,
} from "./shared/grantDirectory.ts";
import { NODE_SCOPE, placeLabel, scopeOptions } from "./shared/grantPlaces.ts";
import { seesOnly, seesText } from "./shared/GrantSummary.ts";
import { LockedBecause, rowReason } from "./shared/LockedBecause.ts";
import { panelOrigin } from "./shared/panelOrigin.ts";
import { PermissionOutline } from "./shared/PermissionOutline.ts";
import {
  emptyDraft,
  EXPIRIES,
  Expiry,
  expiresAtOf,
  grantedOn,
  isBuiltInRole,
  keptOn,
  MAX_TOKEN_NAME,
  refilledWith,
  type ShownScope,
  shownOf,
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
  PickedScope: { scope: Access.Scope },
  AddedScope: { scope: Access.Scope },
  RemovedScope: { scope: Access.Scope },
  FollowedRole: { role: Schema.String },
  ChangedPermissions: { held: PermissionIds, along: PermissionIds },
  ClickedAddNodeRead: {},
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

const reachText = (directory: GrantDirectory, shown: ShownScope) => {
  if (shown.role !== null) {
    const role = roleNameOn(directory, shown.scope, shown.role);
    const [first, ...rest] = shown.extras;
    if (first === undefined) return role;
    const label = Permissions.labelOn(first, shown.scope);
    return `${role} + ${label}${rest.length === 0 ? "" : ` +${rest.length}`}`;
  }
  const granted = grantedOn(shown);
  const [first] = granted;
  if (first === undefined) return "No permissions yet";
  if (seesOnly(granted)) return seesText(shown.scope);
  return granted.length === 1
    ? Permissions.labelOn(first, shown.scope)
    : `${granted.length} permissions`;
};

const knownOn = (shown: ShownScope) =>
  shown.role !== null && shown.rolePermissions === undefined
    ? Permissions.closed(shown.beside)
    : shown.permissions;

const roleNoteOf = (
  request: TokenRequest,
  form: TokenForm,
  directory: GrantDirectory,
  picked: ShownScope,
) => {
  const was =
    request._tag === "Edit"
      ? (form.origin.find(({ scope }) => scope === picked.scope)?.role ?? null)
      : null;
  if (picked.role !== null) {
    if (picked.rolePermissions !== undefined) return null;
    const name = roleNameOn(directory, picked.scope, picked.role);
    return was === picked.role
      ? `${name} permissions are unavailable. The token keeps the role and any permissions you add here.`
      : `${name} permissions are unavailable.`;
  }
  if (was === null) return null;
  const name = roleNameOn(directory, picked.scope, was);
  return isBuiltInRole(was)
    ? `No longer following ${name}.`
    : `Changes to ${name} no longer affect this scope.`;
};

const ScopeList = (
  h: H,
  directory: GrantDirectory,
  form: TokenForm,
  picked: ShownScope | null,
  saving: boolean,
) => {
  const taken = new Set(form.drafts.map(({ scope }) => scope));
  const free = directory.places.some(({ scope }) => !taken.has(scope));
  return h.div.class("flex min-w-0 flex-col gap-2").children(
    h.span.class("text-xs text-muted-foreground").children("Scopes"),
    form.drafts.length === 0
      ? null
      : h.div
          .attrs({ role: "group", "aria-label": "Scopes on this token" })
          .class("flex flex-col gap-1 md:max-h-72 md:overflow-y-auto")
          .children(
            shownDraftsOf(form, directory).map((shown) => {
              const label = placeLabel(directory.places, shown.scope);
              const selected = shown.scope === picked?.scope;
              return h.div
                .key(shown.scope)
                .class(
                  "flex items-center rounded-md border",
                  selected
                    ? "border-foreground/30 bg-muted"
                    : "border-transparent hover:bg-muted/50",
                )
                .children(
                  PlainButton(h)
                    .class(
                      "flex min-w-0 flex-1 flex-col items-start gap-0.5 rounded-md py-1.5 pl-2.5 text-left focus-ring pointer-coarse:min-h-11",
                    )
                    .attrs({ "aria-pressed": selected ? "true" : "false" })
                    .on("click", Message.PickedScope({ scope: shown.scope }))
                    .children(
                      h.span.class("w-full truncate text-sm font-medium").children(label),
                      h.span
                        .class("w-full truncate text-xs text-muted-foreground")
                        .children(reachText(directory, shown)),
                    ),
                  Button(h, {
                    variant: "ghost",
                    size: "icon-sm",
                    className: "touch-target relative mx-1",
                    label: `Remove ${label}`,
                    disabled: saving,
                    onPress: Message.RemovedScope({ scope: shown.scope }),
                    children: [Icon(h, "trash")],
                  }),
                );
            }),
          ),
    SelectField(h, {
      key: "add-scope",
      props: {
        label: "Add scope",
        options: scopeOptions(directory.places, taken),
        value: null,
        placeholder: free ? "Add a scope…" : "Every scope is added",
        disabled: saving || !free,
      },
      onEmit: {
        Picked: ({ value }) => {
          const place = directory.places.find(({ scope }) => scope === value);
          return place === undefined ? undefined : Message.AddedScope({ scope: place.scope });
        },
      },
    }),
  );
};

const ScopePermissions = (
  h: H,
  request: TokenRequest,
  form: TokenForm,
  directory: GrantDirectory,
  offers: AccessAnswers,
  picked: ShownScope | null,
  saving: boolean,
) => {
  if (picked === null)
    return h.div
      .class(
        "flex min-h-32 items-center justify-center rounded-lg border border-dashed p-6 text-center text-sm text-muted-foreground",
      )
      .children("Add a scope to pick its permissions.");
  const { scope } = picked;
  const label = placeLabel(directory.places, scope);
  const kept = keptOn(picked);
  const offered = offeredOn(scope);
  const gates = new Map(
    offered.map((permission) => [
      permission,
      gateOf(offers, tokenCheck(request, [{ scope, permission }])),
    ]),
  );
  const roles = rolesOn(directory, scope);
  const listed = roles.some(({ id }) => id === picked.role);
  const note = roleNoteOf(request, form, directory, picked);
  return h.div
    .key(scope)
    .class("flex min-w-0 flex-col gap-2")
    .children(
      h.div.class("flex flex-wrap items-center justify-between gap-2").children(
        h.span
          .class("min-w-0 text-xs wrap-anywhere text-muted-foreground")
          .children("Permissions on ", h.span.class("font-medium text-foreground").children(label)),
        h.div.class("w-60 max-sm:w-full").children(
          SelectField(h, {
            key: `role-${scope}`,
            props: {
              label: "Role to follow",
              placeholder: picked.role === null ? "Follow a role…" : reachText(directory, picked),
              value: listed && picked.extras.length === 0 ? picked.role : null,
              disabled: saving,
              options: roles.map(({ id, name }) => ({
                value: id,
                label: name,
                roleId: id,
                disabled: !gateOf(offers, tokenCheck(request, [{ scope, roleId: id }])).allowed,
              })),
            },
            onEmit: { Picked: ({ value }) => Message.FollowedRole({ role: value }) },
          }),
        ),
      ),
      LockedBecause(h, {
        lead: "A token can only be given what you hold yourself.",
        gates: [...gates].flatMap(([id, gate]) => (kept.has(id) ? [] : [gate])),
        name: (at) =>
          at === NODE_SCOPE ? "on the node" : `on ${placeLabel(directory.places, at)}`,
      }),
      PermissionOutline(h, {
        key: `outline-${scope}`,
        props: {
          label: `Permissions on ${label}`,
          held: [...knownOn(picked)],
          along: [...picked.along],
          elsewhere: picked.role !== null,
          listed: offered,
          blocked: [...gates].flatMap(([id, gate]) => {
            const reason = kept.has(id) ? null : rowReason(gate);
            return reason === null ? [] : [{ id, reason }];
          }),
          scope,
          editable: true,
          disabled: saving,
        },
        onEmit: { Changed: (change) => Message.ChangedPermissions(change) },
      }),
      note === null
        ? null
        : h.p
            .class("flex items-start gap-1.5 text-xs text-pretty text-muted-foreground")
            .attr("role", "note")
            .children(Icon(h, "info", "mt-0.5 size-3.5"), note),
    );
};

const MOST_PLACES = 3;

const ReadOnlyAccess = (h: H, form: TokenForm, directory: GrantDirectory) => {
  if (form.origin.length === 0)
    return h.div
      .class("flex flex-col items-start gap-2 text-sm text-pretty text-muted-foreground")
      .children(
        h.p.children(
          form.unsure
            ? "alloco couldn’t check your permissions. Reopen this dialog to retry, or choose permissions manually."
            : "You can’t grant the Viewer role. Choose individual permissions instead.",
        ),
        Button(h, {
          size: "sm",
          onPress: Message.PickedKind({ kind: "choose" }),
          children: ["Choose what it may do"],
        }),
      );
  const named = form.origin.slice(0, MOST_PLACES).map(({ scope, role }) => {
    const place = placeLabel(directory.places, scope);
    return role === null ? place : `${roleNameOn(directory, scope, role)} on ${place}`;
  });
  const more = form.origin.length - named.length;
  return h.p
    .class("text-sm text-pretty text-muted-foreground")
    .children(`${named.join(", ")}${more > 0 ? ` and ${more} more` : ""} (read-only).`);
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

const FormBody = (
  h: H,
  dialog: DialogParts,
  view: {
    readonly request: TokenRequest;
    readonly form: TokenForm;
    readonly directory: GrantDirectory;
    readonly offers: AccessAnswers;
    readonly mayReadNode: boolean;
    readonly now: DateTime.Utc | null;
    readonly saving: boolean;
    readonly problem: Problem | null;
  },
) => {
  const { request, form, directory, saving } = view;
  const token = tokenOf(request);
  const picked = pickedDraftOf(form, directory);
  const node = shownDraftsOf(form, directory).find(({ scope }) => scope === NODE_SCOPE);
  const offersNode = view.mayReadNode && node?.permissions.has("node.read") !== true;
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
        h.span.class("text-xs text-muted-foreground").children("Expires"),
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
        token === null && form.expiry === "never"
          ? InlineCallout(h, {
              tone: "warning",
              text: "This token stays active until you revoke it.",
            })
          : null,
      ),
    ),
    token === null
      ? h.div.class("flex flex-col gap-1.5").children(
          h.span.class("text-xs text-muted-foreground").children("Access"),
          Pills(h, {
            key: "kind",
            label: "Access",
            value: form.kind,
            items: ACCESS_KINDS.filter(
              ({ value }) => request._tag !== "Pair" || value !== "account",
            ),
            disabled: saving,
            onPick: (value) => {
              const picked = ACCESS_KINDS.find((each) => each.value === value);
              return Message.PickedKind({ kind: picked?.value ?? form.kind });
            },
          }),
        )
      : null,
    form.kind === "account"
      ? AccountAccess(h, until)
      : form.kind === "read"
        ? ReadOnlyAccess(h, form, directory)
        : h.div.class("flex flex-col gap-4").children(
            ScopeList(h, directory, form, picked, saving),
            offersNode
              ? h.div.class("flex items-center justify-between gap-3").children(
                  h.p
                    .class("text-xs text-pretty text-muted-foreground")
                    .children(`${Permissions.labelOn("node.read", NODE_SCOPE)}, and builds.`),
                  Button(h, {
                    size: "sm",
                    disabled:
                      saving || !gateOf(view.offers, tokenCheck(request, [nodeReadGrant])).allowed,
                    onPress: Message.ClickedAddNodeRead(),
                    children: [Icon(h, "plus"), "Add to token"],
                  }),
                )
              : null,
            ScopePermissions(h, request, form, directory, view.offers, picked, saving),
          ),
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
    me: { query: GetMe, args: () => ({}) },
    views: {
      query: CheckAccess,
      args: ({ props: { request, directory } }) =>
        request === null || request._tag === "Edit" || directory.places.length === 0
          ? undefined
          : { checks: directory.places.map(viewCheckOf) },
      onChange: () => Message.LearnedStart(),
    },
    offers: {
      query: CheckAccess,
      args: ({ props: { directory }, model: { request, form } }) => {
        if (request === null || form === null) return undefined;
        const checks = offerChecksOf(request, form, directory);
        return form.kind === "choose"
          ? { checks: [...checks, tokenCheck(request, [nodeReadGrant])] }
          : undefined;
      },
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
    const editPicked = (change: (shown: ShownScope) => TokenForm["drafts"][number]) =>
      edit((was) => {
        const picked = pickedDraftOf(was, directory);
        return picked === null
          ? was
          : {
              ...was,
              drafts: was.drafts.map((draft) =>
                draft.scope === picked.scope ? change(picked) : draft,
              ),
            };
      });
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
      PickedKind: ({ kind }) =>
        edit((was) => ({ ...was, kind, drafts: kind === "read" ? was.origin : was.drafts })),
      PickedScope: ({ scope }) => edit((was) => ({ ...was, scope })),
      AddedScope: ({ scope }) =>
        edit((was) => ({ ...was, scope, drafts: [...was.drafts, emptyDraft(scope)] })),
      RemovedScope: ({ scope }) =>
        edit((was) => ({ ...was, drafts: was.drafts.filter((draft) => draft.scope !== scope) })),
      FollowedRole: ({ role }) =>
        editPicked((shown) => {
          const found = rolesOn(directory, shown.scope).find(({ id }) => id === role);
          return found === undefined ? shown : refilledWith(shown, found.id);
        }),
      ChangedPermissions: ({ held: next, along }) =>
        editPicked((shown) => withPermissions(shown, new Set(next), new Set(along))),
      ClickedAddNodeRead: () =>
        edit((was) => {
          const node = was.drafts.find(({ scope }) => scope === NODE_SCOPE);
          const shown = shownOf(node ?? emptyDraft(NODE_SCOPE), permissionsOfRoleIn(directory));
          const next = withPermissions(shown, Permissions.closed([...knownOn(shown), "node.read"]));
          return {
            ...was,
            scope: NODE_SCOPE,
            drafts:
              node === undefined
                ? [...was.drafts, next]
                : was.drafts.map((draft) => (draft.scope === NODE_SCOPE ? next : draft)),
          };
        }),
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
      wide: true,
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
                mayReadNode: retainedQueryValue(h.queries.me)?.node.includes("node.read") === true,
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
