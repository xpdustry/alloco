import { Permissions, Places } from "@alloco/contract/pure";
import { useEffect, useState, type ReactNode } from "react";

import { useMintToken, useUpdateToken } from "../api/auth.ts";
import { type Capability, useCapabilities, useCapability } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import { useMe } from "../navigation/me.ts";
import { LockedBecause, refusedIn, rowReason } from "../org/LockedBecause.tsx";
import { PermissionOutline } from "../org/PermissionOutline.tsx";
import { REMOVE_MARK, useRowFocus } from "../projects/rowFocus.ts";
import { Button } from "../ui/Button.tsx";
import { Callout } from "../ui/Callout.tsx";
import { cn } from "../ui/cn.ts";
import { CopyValue } from "../ui/CopyValue.tsx";
import { Dialog } from "../ui/Dialog.tsx";
import { DialogCancel } from "../ui/DialogCancel.tsx";
import { Field, Input, Select } from "../ui/Field.tsx";
import { Frozen } from "../ui/FormSurface.tsx";
import { Icon } from "../ui/Icons.tsx";
import { Pills } from "../ui/Pills.tsx";
import { FormProblem, ProblemBanner } from "../ui/ProblemBanner.tsx";
import { RemoveButton } from "../ui/RemoveButton.tsx";
import { Time, useNow } from "../ui/Time.tsx";
import { toast } from "../ui/Toaster.tsx";
import { Tooltip } from "../ui/Tooltip.tsx";
import { permissionLabel, seesOnly, seesText } from "./GrantChips.tsx";
import {
  NODE_SCOPE,
  type Place,
  placeLabel,
  sameGrants,
  scopeOptions,
  type TokenGrant,
} from "./grants.ts";
import {
  countOn,
  draftsOfGrants,
  emptyDraft,
  EXPIRIES,
  type Expiry,
  expiresAtOf,
  filledWith,
  grantedOn,
  grantsOfDrafts,
  isBuiltInRole,
  keptOn,
  MAX_TOKEN_NAME,
  refilledWith,
  type ScopeDraft,
  type ShownScope,
  shownOf,
  startDrafts,
  viewerOn,
  withPermissions,
} from "./tokenDraft.ts";
import {
  type GrantDirectory,
  type ScopeRole,
  useGrantDirectory,
  useLoadedOnce,
} from "./useGrantDirectory.ts";

type Token = Schemas["AgentToken"];

const secretOf = (created: Schemas["AgentTokenCreated"] | undefined) => created?.secret ?? null;

/** Minting or updating `token` with `grants`: what the server checks against its owner's access. */
const checkOf = (token: string | null, grants?: ReadonlyArray<TokenGrant>): Schemas["Check"] =>
  token === null
    ? { action: "token.mint", targets: { grants: [...(grants ?? [])] } }
    : {
        action: "token.update",
        targets: { resource: token, ...(grants === undefined ? {} : { grants: [...grants] }) },
      };

function ExpiryField({
  expiry,
  onExpiry,
}: {
  readonly expiry: Expiry;
  readonly onExpiry: (expiry: Expiry) => void;
}) {
  return (
    <div className="flex flex-col gap-1.5">
      <span className="text-xs text-muted-foreground">Expires</span>
      <Pills label="Expires" value={expiry} choices={EXPIRIES} onChange={onExpiry} />
      {expiry === "never" ? (
        <Callout inline tone="warning">
          This token stays active until you revoke it.
        </Callout>
      ) : null}
    </div>
  );
}

function KnownExpiry({ token }: { readonly token: Token }) {
  return (
    <div className="flex flex-col gap-1.5">
      <span className="text-xs text-muted-foreground">Expires</span>
      <span className="flex h-8 items-center text-sm">
        {token.expiresAt === null ? "Never" : <Time at={token.expiresAt} />}
      </span>
    </div>
  );
}

function TokenBasics({
  token,
  name,
  expiry,
  pending,
  onName,
  onExpiry,
}: {
  readonly token: Token | null;
  readonly name: string;
  readonly expiry: Expiry;
  readonly pending: boolean;
  readonly onName: (name: string) => void;
  readonly onExpiry: (expiry: Expiry) => void;
}) {
  return (
    <div className="flex flex-col gap-4 sm:flex-row sm:items-start">
      <Field label="Name" className="min-w-0 flex-1">
        {(id) => (
          <Input
            id={id}
            // Minting starts at the name; an edit opens on what the token can do.
            data-autofocus={token === null ? true : undefined}
            value={name}
            maxLength={MAX_TOKEN_NAME}
            placeholder="laptop"
            autoComplete="off"
            disabled={pending}
            onChange={(event) => onName(event.target.value)}
          />
        )}
      </Field>
      {token === null ? (
        <ExpiryField expiry={expiry} onExpiry={onExpiry} />
      ) : (
        <KnownExpiry token={token} />
      )}
    </div>
  );
}

/** Show what `node.read` permits before an owner chooses it, never expand grants by default. */
function NodeReadHint({
  tokenId,
  pending,
  onAdd,
}: {
  readonly tokenId: string | null;
  readonly pending: boolean;
  readonly onAdd: () => void;
}) {
  const gate = useCapability(checkOf(tokenId, [{ scope: NODE_SCOPE, permission: "node.read" }]));
  return (
    <div className="flex items-center gap-2 md:flex-col md:items-start md:border-t md:pt-3">
      <p className="text-xs text-pretty text-muted-foreground">
        {permissionLabel("node.read")}, and builds.
      </p>
      <Button size="sm" disabled={pending || !gate.allowed} onClick={onAdd}>
        <Icon name="plus" />
        Add to token
      </Button>
    </div>
  );
}

/** A role and what is held beside it, as GrantChips says it: "Operator + Edit settings +1". */
const followedText = (shown: ShownScope, role: string) => {
  const [first, ...rest] = shown.extras;
  if (first === undefined) return role;
  return `${role} + ${permissionLabel(first, shown.scope)}${rest.length === 0 ? "" : ` +${rest.length}`}`;
};

const reachText = (draft: ShownScope, role: string | null) => {
  const held = grantedOn(draft);
  if (role !== null) return followedText(draft, role);
  const [first] = held;
  if (first === undefined) return "No permissions yet";
  if (seesOnly(held)) return seesText(draft.scope);
  return held.length === 1 ? permissionLabel(first, draft.scope) : `${held.length} permissions`;
};

function ScopeRow({
  label,
  role,
  draft,
  selected,
  pending,
  onPick,
  onRemove,
}: {
  readonly label: string;
  /** The role the scope follows, by name. */
  readonly role: string | null;
  readonly draft: ShownScope;
  readonly selected: boolean;
  readonly pending: boolean;
  readonly onPick: () => void;
  readonly onRemove: () => void;
}) {
  const empty = role === null && grantedOn(draft).length === 0;
  return (
    <div
      className={cn(
        "group relative rounded-md border",
        selected ? "border-foreground/30 bg-muted" : "border-transparent hover:bg-muted/50",
      )}
    >
      <Tooltip content={label} className="flex w-full min-w-0">
        <button
          type="button"
          aria-pressed={selected}
          className="flex w-full min-w-0 flex-col items-start gap-0.5 rounded-md py-1.5 pr-8 pl-2.5 text-left focus-ring pointer-coarse:pr-13"
          onClick={onPick}
        >
          <span className="w-full truncate text-sm font-medium">{label}</span>
          <span
            className={cn(
              "w-full truncate text-xs",
              empty ? "text-muted-foreground/70 italic" : "text-muted-foreground",
            )}
          >
            {reachText(draft, role)}
          </span>
        </button>
      </Tooltip>
      <RemoveButton
        {...REMOVE_MARK}
        size="icon-xs"
        inset
        className="absolute top-1/2 right-1.5 -translate-y-1/2"
        label={`Remove ${label}`}
        disabled={pending}
        onClick={onRemove}
      />
    </div>
  );
}

/** Every scope the token acts on, what it holds there, and the one control that adds another. */
function ScopeList({
  directory,
  drafts,
  current,
  pending,
  onPick,
  onAdd,
  onRemove,
}: {
  readonly directory: GrantDirectory;
  readonly drafts: ReadonlyArray<ShownScope>;
  readonly current: string | undefined;
  readonly pending: boolean;
  readonly onPick: (scope: string) => void;
  readonly onAdd: (scope: string) => void;
  readonly onRemove: (scope: string) => void;
}) {
  const taken = new Set(drafts.map((draft) => draft.scope));
  const free = directory.places.some((place) => !taken.has(place.scope));
  const focus = useRowFocus<HTMLDivElement>();
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <span className="text-xs text-muted-foreground">Scopes</span>
      {drafts.length === 0 ? null : (
        <div
          ref={focus.list}
          role="group"
          aria-label="Scopes on this token"
          className="flex flex-col gap-1 md:max-h-72 md:overflow-y-auto"
        >
          {drafts.map((draft, index) => (
            <ScopeRow
              key={draft.scope}
              label={placeLabel(directory.places, draft.scope)}
              role={draft.role === null ? null : directory.roleName(draft.scope, draft.role)}
              draft={draft}
              selected={draft.scope === current}
              pending={pending}
              onPick={() => onPick(draft.scope)}
              onRemove={() => {
                onRemove(draft.scope);
                focus.removed(index);
              }}
            />
          ))}
        </div>
      )}
      <Select
        aria-label="Add scope"
        className="w-full"
        placeholder={free ? "Add a scope…" : "Every scope is added"}
        disabled={pending || !free}
        value=""
        options={scopeOptions(directory.places, taken)}
        onValueChange={onAdd}
      />
    </div>
  );
}

/**
 * Makes the scope follow one of the roles it lives under; one beyond this person's own access is off.
 * With permissions held beside the role, it names both and picking the role again drops them.
 */
function RoleFill({
  roles,
  draft,
  followed,
  tokenId,
  onFill,
}: {
  readonly roles: ReadonlyArray<ScopeRole>;
  readonly draft: ShownScope;
  /** What the scope follows, as its row says it. */
  readonly followed: string | null;
  readonly tokenId: string | null;
  readonly onFill: (draft: ScopeDraft) => void;
}) {
  const gates = useCapabilities(
    roles.map((role) => checkOf(tokenId, grantsOfDrafts([filledWith(draft.scope, role.id)]))),
  );
  if (roles.length === 0) return null;
  const listed = roles.some((role) => role.id === draft.role);
  const matched = listed && draft.extras.length === 0 ? (draft.role ?? "") : "";
  const choices = roles.map((role, at) => ({
    value: role.id,
    label: role.name,
    disabled: gates[at]?.allowed !== true,
  }));
  const fill = (id: string) => {
    if (roles.some((each) => each.id === id)) onFill(refilledWith(draft, id));
  };
  return (
    <Select
      // Base UI puts back the value it mounted with when the shown one leaves the list, and says
      // so as a change: remounted when the followed role stops being listed, that changes nothing.
      // Only then: a remount on every pick would drop keyboard focus out of the dialog.
      key={String(draft.role !== null && !listed)}
      aria-label="Role to follow"
      className="h-7 w-60 shrink-0 max-sm:w-full"
      placeholder={followed ?? "Follow a role…"}
      value={matched}
      options={choices}
      onValueChange={fill}
    />
  );
}

/** A role on the scope this person cannot read, and whether the token holds it already. */
interface Unread {
  readonly id: string;
  readonly saved: boolean;
}

/** What the pane says about the scope's role: one it cannot read, or one it left. */
const noteOf = (
  unread: Unread | null,
  unreadName: string | null,
  left: string | null,
  leftName: string | null,
) => {
  if (unread !== null && unreadName !== null) {
    return unread.saved
      ? `${unreadName} permissions are unavailable. The token keeps the role and any permissions you add here.`
      : `${unreadName} permissions are unavailable.`;
  }
  if (left === null || leftName === null) return null;
  return isBuiltInRole(left)
    ? `No longer following ${leftName}.`
    : `Changes to ${leftName} no longer affect this scope.`;
};

function ScopePane({
  directory,
  draft,
  left,
  unread,
  tokenId,
  onChange,
}: {
  readonly directory: GrantDirectory;
  readonly draft: ShownScope | undefined;
  /** The role this scope followed when the form opened, if it no longer does. */
  readonly left: string | null;
  readonly unread: Unread | null;
  readonly tokenId: string | null;
  readonly onChange: (draft: ScopeDraft) => void;
}) {
  const kind = Places.kindOfScope(draft?.scope ?? NODE_SCOPE);
  // The floor is offered too: ticked alone, the token sees the place and no more.
  const offered = Permissions.PERMISSIONS.filter((each) => Places.reaches(each.id, kind)).map(
    (each) => each.id,
  );
  const gates = useCapabilities(
    draft === undefined
      ? []
      : offered.map((permission) => checkOf(tokenId, [{ scope: draft.scope, permission }])),
  );
  if (draft === undefined) {
    return (
      <div className="flex min-h-48 flex-1 items-center justify-center rounded-lg border border-dashed border-border p-6 text-center text-sm text-muted-foreground">
        Add a scope to pick its permissions.
      </div>
    );
  }
  // What the token keeps is not given again, so only what would be added is marked.
  const kept = keptOn(draft);
  const label = placeLabel(directory.places, draft.scope);
  const role = draft.role === null ? null : directory.roleName(draft.scope, draft.role);
  const nameOf = (id: string | null) => (id === null ? null : directory.roleName(draft.scope, id));
  const note = noteOf(unread, nameOf(unread?.id ?? null), left, nameOf(left));
  return (
    <div className="flex min-w-0 flex-1 flex-col gap-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="min-w-0 text-xs wrap-anywhere text-muted-foreground">
          Permissions on <span className="font-medium text-foreground">{label}</span>
        </span>
        <RoleFill
          roles={directory.rolesOn(draft.scope)}
          draft={draft}
          followed={role === null ? null : followedText(draft, role)}
          tokenId={tokenId}
          onFill={onChange}
        />
      </div>
      <LockedBecause
        lead="A token can only be given what you hold yourself."
        {...refusedIn(offered.flatMap((id, at) => (kept.has(id) ? [] : (gates[at] ?? []))))}
        name={(scope) =>
          scope === NODE_SCOPE ? "on the node" : `on ${placeLabel(directory.places, scope)}`
        }
      />
      <PermissionOutline
        // A fresh outline for each place: what it unfolds follows what is held there.
        key={draft.scope}
        label={`Permissions on ${label}`}
        held={knownPermissions(draft)}
        elsewhere={draft.role !== null}
        listed={(permission) => offered.includes(permission)}
        scope={draft.scope}
        blocked={(permission) =>
          kept.has(permission) ? null : rowReason(gates[offered.indexOf(permission)])
        }
        along={draft.along}
        onChange={(next, along) => onChange(withPermissions(draft, next, along))}
      />
      {note === null ? null : (
        <p
          role="note"
          className="flex items-start gap-1.5 text-xs text-pretty text-muted-foreground"
        >
          <Icon name="info" className="mt-0.5 size-3.5 shrink-0" />
          {note}
        </p>
      )}
    </div>
  );
}

/** What the outline shows: under a role that cannot be read, only what is held beside it. */
const knownPermissions = (draft: ShownScope): ReadonlySet<Permissions.PermissionId> =>
  draft.role !== null && draft.rolePermissions === undefined
    ? Permissions.closed(draft.beside)
    : draft.permissions;

interface Start {
  readonly name: string;
  readonly drafts: ReadonlyArray<ScopeDraft>;
  /** Some of what the drafts follow from could not be read or checked. */
  readonly unsure?: boolean;
}

/** Why the form cannot be sent yet, or what sending it does: the footer always says one. */
interface Status {
  readonly ready: boolean;
  readonly text: string;
  readonly tone: "hint" | "denied" | "quiet";
}

const plural = (count: number, one: string) => `${count} ${one}${count === 1 ? "" : "s"}`;

/** What the grants allow: permissions counted one by one, and roles this person cannot read apart. */
interface Reach {
  readonly permissions: number;
  readonly unread: number;
}

const reachWords = ({ permissions, unread }: Reach) =>
  [
    ...(permissions === 0 && unread > 0 ? [] : [plural(permissions, "permission")]),
    ...(unread === 0 ? [] : [plural(unread, "unreadable role")]),
  ].join(" and ");

const reachOf = (grants: ReadonlyArray<TokenGrant>, reach: Reach, renameOnly: boolean): Status => {
  const scopes = new Set(grants.map((grant) => grant.scope)).size;
  const text = renameOnly
    ? "Only the name changes."
    : grants.length === 0
      ? "Removes every permission."
      : `${reachWords(reach)} on ${plural(scopes, "scope")}.`;
  return { ready: true, text, tone: "quiet" };
};

const hint = (text: string): Status => ({ ready: false, text, tone: "hint" });

const statusOf = ({
  token,
  name,
  grants,
  reach,
  regranted,
  whole,
}: {
  readonly token: Token | null;
  readonly name: string;
  readonly grants: ReadonlyArray<TokenGrant>;
  readonly reach: Reach;
  readonly regranted: boolean;
  readonly whole: Capability;
}): Status => {
  if (name === "") return hint("Name the token.");
  if (token === null && grants.length === 0) return hint("Pick at least one permission.");
  if (token !== null && name === token.name && !regranted) return hint("Nothing changed yet.");
  if (!whole.allowed) {
    return {
      ready: false,
      text: whole.reason,
      tone: whole.state === "checking" ? "quiet" : "denied",
    };
  }
  return reachOf(grants, reach, token !== null && !regranted);
};

/** A token that follows its owner holds no grants: only its name and date are its own. */
const accountStatus = ({
  token,
  name,
  whole,
  expiresAt,
}: {
  readonly token: Token | null;
  readonly name: string;
  readonly whole: Capability;
  readonly expiresAt: string | null;
}): Status => {
  if (name === "") return hint("Name the token.");
  if (token !== null) {
    return name === token.name
      ? hint("Nothing changed yet.")
      : { ready: true, text: "Only the name changes.", tone: "quiet" };
  }
  if (!whole.allowed) {
    return {
      ready: false,
      text: whole.reason,
      tone: whole.state === "checking" ? "quiet" : "denied",
    };
  }
  return {
    ready: true,
    text: `Follows your account permissions until ${expiresAt === null ? "revoked" : "expiry"}.`,
    tone: "quiet",
  };
};

const TONES: Readonly<Record<Status["tone"], string>> = {
  hint: "text-foreground",
  denied: "text-destructive",
  quiet: "text-muted-foreground",
};

function TokenFooter({
  save,
  refusal,
  pending,
  status,
  onClose,
  onSave,
}: {
  readonly save: string;
  /** An agent that asked is told no: that is an answer, not a way out. */
  readonly refusal: string | null;
  readonly pending: boolean;
  readonly status: Status;
  readonly onClose: () => void;
  readonly onSave: () => void;
}) {
  return (
    <>
      <div className="mr-auto flex min-w-0 flex-col gap-0.5 text-xs">
        <span className="hidden items-center gap-1.5 text-muted-foreground sm:flex">
          <Icon name="shield" className="size-3.5 shrink-0" />
          Bounded by your own access.
        </span>
        <span role="status" className={cn("wrap-anywhere sm:pl-5", TONES[status.tone])}>
          {status.text}
        </span>
      </div>
      <div className="ml-auto flex items-center gap-2 max-sm:w-full max-sm:[&_button]:flex-1">
        {refusal === null ? (
          <DialogCancel disabled={pending} onClick={onClose} />
        ) : (
          // oxlint-disable-next-line alloco/panel-dialog -- Deny answers the agent that asked, so a sheet keeps it beside its ×.
          <Button variant="ghost" disabled={pending} onClick={onClose}>
            {refusal}
          </Button>
        )}
        <Button variant="default" loading={pending} disabled={!status.ready} onClick={onSave}>
          {save}
        </Button>
      </div>
    </>
  );
}

const formCheckOf = (
  tokenId: string | null,
  grants: ReadonlyArray<TokenGrant>,
  regranted: boolean,
): Schemas["Check"] =>
  tokenId !== null && !regranted ? checkOf(tokenId) : checkOf(tokenId, grants);

/** An agent's request the new token answers: what it says, and how to refuse it. */
interface Asked {
  readonly title: string;
  readonly notice: ReactNode;
  readonly onDeny: () => void;
}

const wordsOf = (token: Token | null, asked: Asked | undefined) => {
  if (asked !== undefined) return { title: asked.title, save: "Approve", refusal: "Deny" };
  return token === null
    ? { title: "New token", save: "Create token", refusal: null }
    : { title: `Edit ${token.name}`, save: "Save changes", refusal: null };
};

/**
 * What the drafts allow, counted as the outline ticks them: a role this person cannot read is not
 * counted as any number of permissions.
 */
const reachOfDrafts = (shown: ReadonlyArray<ShownScope>): Reach => ({
  permissions: shown.reduce((sum, draft) => sum + countOn(draft), 0),
  unread: shown.filter((draft) => draft.role !== null && draft.rolePermissions === undefined)
    .length,
});

/** What the picked scope's pane says about its role; a new token has nothing to keep or leave yet. */
const notesOf = (
  saved: boolean,
  origin: ReadonlyArray<ScopeDraft>,
  current: ShownScope | undefined,
) => {
  const was = saved ? (origin.find((draft) => draft.scope === current?.scope)?.role ?? null) : null;
  const role = current?.role ?? null;
  return {
    left: role === null && current !== undefined ? was : null,
    unread:
      role !== null && current?.rolePermissions === undefined
        ? { id: role, saved: was === role }
        : null,
  };
};

/** Whether the owner may give the read-only role on `place`, as the node checks a mint. */
const viewCheckOf = (place: Place): Schemas["Check"] => ({
  action: "token.mint",
  targets: { grants: [{ scope: place.scope, roleId: viewerOn(place) }] },
});

/**
 * A new token's directory and start: read-only on the places its owner holds, asked of the node,
 * so someone in one project or on one server starts there. The form keeps the start it opens with,
 * so it waits for `loaded`, and a start missing an answer says so.
 */
export const useNewToken = (org: string | null, name = "") => {
  const directory = useGrantDirectory();
  const gates = useCapabilities(directory.places.map(viewCheckOf));
  const mayView = (scope: string) => {
    const gate = gates[directory.places.findIndex((place) => place.scope === scope)];
    return gate === undefined || gate.state === "checking" ? undefined : gate.allowed;
  };
  const drafts = startDrafts(directory.places, org, mayView, directory.settledUnder);
  const loaded = useLoadedOnce(directory.orgsLoading || drafts === undefined);
  const unsure = directory.failure !== null || gates.some((gate) => gate.state === "failed");
  return { directory, start: { name, drafts: drafts ?? [], unsure }, loaded };
};

/** How a new token is made: read-only (the default), the owner's own access, or picked by hand. */
type Kind = "read" | "account" | "choose";

const KINDS: ReadonlyArray<{ readonly value: Kind; readonly label: string }> = [
  { value: "read", label: "Read-only, for agents" },
  { value: "account", label: "Same as my account" },
  { value: "choose", label: "Choose" },
];

/** A read-only token's place and role: "Viewer on Acme". */
const readOnlyText = (directory: GrantDirectory, draft: ScopeDraft) => {
  const place = placeLabel(directory.places, draft.scope);
  return draft.role === null ? place : `${directory.roleName(draft.scope, draft.role)} on ${place}`;
};

const expiryDay = new Intl.DateTimeFormat("en-GB", { dateStyle: "medium" });

/** What "Same as my account" means, said where it is picked. */
function AccountNotice({ until }: { readonly until: string | null }) {
  return (
    <p role="note" className="flex items-start gap-1.5 text-sm text-pretty">
      <Icon name="alert" className="mt-0.5 size-4 shrink-0 text-warning-foreground" />
      <span>
        Anyone with this token can do nearly everything you can until{" "}
        {until === null ? (
          "you revoke it"
        ) : (
          <time dateTime={until}>{expiryDay.format(new Date(until))}</time>
        )}
        . Invitations and permissions granted with it survive{" "}
        {until === null ? "revocation" : "expiry"}.
      </span>
    </p>
  );
}

/** The plain choice a new token starts with. */
function AccessChoice({
  kind,
  asked,
  onKind,
}: {
  readonly kind: Kind;
  /** An agent asking to connect is given a token by grants: the node pairs no other kind. */
  readonly asked: boolean;
  readonly onKind: (kind: Kind) => void;
}) {
  return (
    <div className="flex flex-col gap-1.5 [&_button]:touch-target">
      <span className="text-xs text-muted-foreground">Access</span>
      <Pills
        label="Access"
        value={kind}
        choices={asked ? KINDS.filter((each) => each.value !== "account") : KINDS}
        onChange={onKind}
      />
    </div>
  );
}

/** How many places a read-only token names before it counts the rest. */
const NAMED_PLACES = 3;

function ReadOnly({
  directory,
  drafts,
  unsure,
  onChoose,
}: {
  readonly directory: GrantDirectory;
  readonly drafts: ReadonlyArray<ScopeDraft>;
  readonly unsure: boolean;
  readonly onChoose: () => void;
}) {
  if (drafts.length === 0) {
    return (
      <div className="flex flex-col items-start gap-2 text-sm text-pretty text-muted-foreground">
        <p>
          {unsure
            ? "alloco couldn't check your permissions. Reopen this dialog to retry, or choose permissions manually."
            : "You can't grant the Viewer role. Choose individual permissions instead."}
        </p>
        <Button size="sm" onClick={onChoose}>
          Choose what it may do
        </Button>
      </div>
    );
  }
  const named = drafts.slice(0, NAMED_PLACES).map((draft) => readOnlyText(directory, draft));
  const more = drafts.length - named.length;
  return (
    <p className="text-sm text-pretty text-muted-foreground">
      {`${named.join(", ")}${more > 0 ? ` and ${more} more` : ""} (read-only).`}
    </p>
  );
}

/** The token's places and what it holds on each, picked by hand. */
function GrantsEditor({
  directory,
  drafts,
  origin,
  tokenId,
  pending,
  onChange,
}: {
  readonly directory: GrantDirectory;
  readonly drafts: ReadonlyArray<ScopeDraft>;
  /** What a saved token held when the form opened; `null` for a new one. */
  readonly origin: ReadonlyArray<ScopeDraft> | null;
  readonly tokenId: string | null;
  readonly pending: boolean;
  readonly onChange: (drafts: ReadonlyArray<ScopeDraft>) => void;
}) {
  const [picked, setPicked] = useState(drafts[0]?.scope);
  // Roles are read live, so a role changed while the form is open shows what it gives now.
  const shown = drafts.map((draft) => shownOf(draft, directory.permissionsOfRole));
  const node = shown.find((draft) => draft.scope === NODE_SCOPE);
  const offerNode =
    useMe().node.includes("node.read") &&
    (node === undefined || !node.permissions.has("node.read"));
  const current = shown.find((draft) => draft.scope === picked) ?? shown[0];
  const { left, unread } = notesOf(origin !== null, origin ?? [], current);

  return (
    <div className="flex flex-col gap-4 md:flex-row md:items-start">
      <div className="flex min-w-0 flex-col gap-2 md:w-60 md:shrink-0 md:gap-3">
        <ScopeList
          directory={directory}
          drafts={shown}
          current={current?.scope}
          pending={pending}
          onPick={setPicked}
          onAdd={(scope) => {
            onChange([...drafts, emptyDraft(scope)]);
            setPicked(scope);
          }}
          onRemove={(scope) => onChange(drafts.filter((draft) => draft.scope !== scope))}
        />
        {offerNode ? (
          <NodeReadHint
            tokenId={tokenId}
            pending={pending}
            onAdd={() => {
              const shownNode =
                node ?? shownOf(emptyDraft(NODE_SCOPE), directory.permissionsOfRole);
              const next = withPermissions(
                shownNode,
                Permissions.closed([...knownPermissions(shownNode), "node.read"]),
              );
              onChange(
                node === undefined
                  ? [...drafts, next]
                  : drafts.map((draft) => (draft.scope === NODE_SCOPE ? next : draft)),
              );
              setPicked(NODE_SCOPE);
            }}
          />
        ) : null}
      </div>
      <ScopePane
        directory={directory}
        draft={current}
        left={left}
        unread={unread}
        tokenId={tokenId}
        onChange={(next) =>
          onChange(drafts.map((draft) => (draft.scope === next.scope ? next : draft)))
        }
      />
    </div>
  );
}

/** What the token may do: the plain choice for a new one, then what that choice gives. */
function TokenAccess({
  token,
  kind,
  asked,
  directory,
  origin,
  unsure,
  drafts,
  until,
  pending,
  onKind,
  onDrafts,
}: {
  readonly token: Token | null;
  readonly kind: Kind;
  readonly asked: boolean;
  readonly directory: GrantDirectory;
  readonly origin: ReadonlyArray<ScopeDraft>;
  readonly unsure: boolean;
  readonly drafts: ReadonlyArray<ScopeDraft>;
  readonly until: string | null;
  readonly pending: boolean;
  readonly onKind: (kind: Kind) => void;
  readonly onDrafts: (drafts: ReadonlyArray<ScopeDraft>) => void;
}) {
  const body =
    kind === "account" || token?.followsOwner === true ? (
      <AccountNotice until={until} />
    ) : kind === "read" ? (
      <ReadOnly
        directory={directory}
        drafts={origin}
        unsure={unsure}
        onChoose={() => onKind("choose")}
      />
    ) : (
      <GrantsEditor
        directory={directory}
        drafts={drafts}
        origin={token === null ? null : origin}
        tokenId={token?.id ?? null}
        pending={pending}
        onChange={onDrafts}
      />
    );
  return token === null ? (
    <>
      <AccessChoice kind={kind} asked={asked} onKind={onKind} />
      {body}
    </>
  ) : (
    body
  );
}

export function TokenForm({
  token,
  asked,
  start,
  directory,
  pending,
  error,
  onSubmit,
  onClose,
}: {
  /** The token being edited; `null` while minting a new one. */
  readonly token: Token | null;
  readonly asked?: Asked;
  readonly start: Start;
  readonly directory: GrantDirectory;
  readonly pending: boolean;
  readonly error: unknown;
  readonly onSubmit: (input: {
    readonly name: string;
    readonly grants: ReadonlyArray<TokenGrant>;
    readonly expiresAt: string | null;
    readonly regranted: boolean;
    readonly followsOwner: boolean;
  }) => void;
  readonly onClose: () => void;
}) {
  const now = useNow();
  const words = wordsOf(token, asked);
  // The form starts from what the token held when it opened, however the directory loads after.
  const [origin] = useState(start);
  const [name, setName] = useState(origin.name);
  const [expiry, setExpiry] = useState<Expiry>("30");
  const [kind, setKind] = useState<Kind>(token === null ? "read" : "choose");
  const [drafts, setDrafts] = useState(origin.drafts);
  const tokenId = token?.id ?? null;
  const account = kind === "account" || token?.followsOwner === true;
  const grants: ReadonlyArray<TokenGrant> = account ? [] : grantsOfDrafts(drafts);
  const regranted = !account && !sameGrants(grants, grantsOfDrafts(origin.drafts));
  const whole = useCapability(formCheckOf(tokenId, grants, regranted));
  const expiresAt = token === null ? expiresAtOf(expiry, now) : null;
  // Roles are read live, so a role changed while the form is open shows what it gives now.
  const shown = drafts.map((draft) => shownOf(draft, directory.permissionsOfRole));
  const reach = reachOfDrafts(shown);
  const status = (account ? accountStatus : statusOf)({
    token,
    name: name.trim(),
    grants,
    reach,
    regranted,
    whole,
    expiresAt,
  });
  return (
    <Dialog
      open
      side="wide"
      onClose={onClose}
      title={words.title}
      dismissible={!pending}
      footer={
        <TokenFooter
          save={words.save}
          refusal={words.refusal}
          pending={pending}
          status={status}
          onClose={asked?.onDeny ?? onClose}
          onSave={() =>
            onSubmit({ name: name.trim(), grants, expiresAt, regranted, followsOwner: account })
          }
        />
      }
    >
      <Frozen pending={pending}>
        <div className="grid grid-cols-1 gap-3 pb-2 md:gap-4">
          {asked?.notice}
          <TokenBasics
            token={token}
            name={name}
            expiry={expiry}
            pending={pending}
            onName={setName}
            onExpiry={setExpiry}
          />
          <TokenAccess
            token={token}
            kind={kind}
            asked={asked !== undefined}
            directory={directory}
            origin={origin.drafts}
            unsure={origin.unsure === true}
            drafts={drafts}
            until={token?.expiresAt ?? expiresAt}
            pending={pending}
            onKind={(next) => {
              if (next === "read") setDrafts(origin.drafts);
              setKind(next);
            }}
            onDrafts={setDrafts}
          />
          <ProblemBanner error={directory.failure?.error ?? null} />
          <FormProblem error={error} />
        </div>
      </Frozen>
    </Dialog>
  );
}

function MintedDialog({
  secret,
  onClose,
}: {
  readonly secret: string;
  readonly onClose: () => void;
}) {
  return (
    <Dialog
      open
      onClose={onClose}
      title="Token created"
      dismissible={false}
      footer={
        <Button variant="default" onClick={onClose}>
          Done
        </Button>
      }
    >
      <div className="flex flex-col gap-2">
        <p className="text-sm">Copy it now. It is shown only once.</p>
        <CopyValue text={secret} what="Token" long="frame" />
        <dl className="flex flex-col gap-1 pt-1 text-xs text-muted-foreground">
          <dt>For MCP over HTTP, use this token at</dt>
          <dd>
            <CopyValue text={`${window.location.origin}/v1/mcp`} what="MCP address" long="wrap" />
          </dd>
          <dt className="pt-1">For client settings, run</dt>
          <dd>
            <CopyValue
              text={`alloco mcp setup --http --url ${window.location.origin}`}
              what="Setup command"
              long="wrap"
            />
          </dd>
        </dl>
      </div>
    </Dialog>
  );
}

/** Longer than the permissions usually take: a form then opens once, not after another dialog. */
const SLOW_MS = 400;

/** What a form shows while the permissions it opens with take their time. */
export function LoadingForm({
  title,
  onClose,
}: {
  readonly title: string;
  readonly onClose: () => void;
}) {
  const [slow, setSlow] = useState(false);
  // oxlint-disable-next-line alloco/no-unreasoned-state-sync -- a timer held while this waits: it goes when the form opens.
  useEffect(() => {
    const timer = setTimeout(() => setSlow(true), SLOW_MS);
    return () => clearTimeout(timer);
  }, []);
  if (!slow) return null;
  return (
    <Dialog open side="wide" onClose={onClose} title={title}>
      <p data-slot="waiting" className="text-sm text-muted-foreground">
        Loading permissions…
      </p>
    </Dialog>
  );
}

function MintForm({
  org,
  onMinted,
  onClose,
}: {
  readonly org: string | null;
  readonly onMinted: (secret: string | null) => void;
  readonly onClose: () => void;
}) {
  const { directory, start, loaded } = useNewToken(org);
  const mint = useMintToken();
  if (!loaded) return <LoadingForm title="New token" onClose={onClose} />;
  return (
    <TokenForm
      token={null}
      start={start}
      directory={directory}
      pending={mint.isPending}
      error={mint.error}
      onSubmit={({ name, grants, expiresAt, followsOwner }) =>
        mint.mutate(
          {
            name,
            grants: [...grants],
            expiresAt,
            ...(followsOwner ? { followsOwner } : {}),
          },
          { onSuccess: (created) => onMinted(secretOf(created)) },
        )
      }
      onClose={onClose}
    />
  );
}

export function MintTokenDialog({
  org,
  onClose,
}: {
  readonly org: string | null;
  readonly onClose: () => void;
}) {
  const [secret, setSecret] = useState<string | null>(null);
  return secret === null ? (
    <MintForm
      org={org}
      onMinted={(minted) => (minted === null ? onClose() : setSecret(minted))}
      onClose={onClose}
    />
  ) : (
    <MintedDialog secret={secret} onClose={onClose} />
  );
}

export function EditTokenDialog({
  token,
  onClose,
}: {
  readonly token: Token;
  readonly onClose: () => void;
}) {
  const directory = useGrantDirectory();
  const update = useUpdateToken();
  // Only the first load: a project appearing elsewhere reloads the directory under the open form.
  const loaded = useLoadedOnce(directory.rolesLoading);
  if (!loaded) {
    return <LoadingForm title={`Edit ${token.name}`} onClose={onClose} />;
  }
  return (
    <TokenForm
      token={token}
      start={{ name: token.name, drafts: draftsOfGrants(token.grants) }}
      directory={directory}
      pending={update.isPending}
      error={update.error}
      onSubmit={({ name, grants, regranted }) =>
        update.mutate(
          {
            tokenId: token.id,
            update: {
              ...(name === token.name ? {} : { name }),
              ...(regranted ? { grants: [...grants] } : {}),
            },
          },
          {
            onSuccess: (saved) => {
              toast("success", `Updated ${saved?.name ?? name}`);
              onClose();
            },
          },
        )
      }
      onClose={onClose}
    />
  );
}
