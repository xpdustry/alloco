import { useState, type ReactNode } from "react";

import { useMintToken, useUpdateToken } from "../api/auth.ts";
import { type Capability, useCapabilities, useCapability } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import { useMe } from "../navigation/me.ts";
import { matrixRows } from "../org/grid.ts";
import { PermissionMatrix, useMatrixGates } from "../org/PermissionMatrix.tsx";
import { Badge } from "../ui/Badge.tsx";
import { Button } from "../ui/Button.tsx";
import { cn } from "../ui/cn.ts";
import { CopyField } from "../ui/CopyButton.tsx";
import { Dialog } from "../ui/Dialog.tsx";
import { Field, Input, Select } from "../ui/Field.tsx";
import { Icon } from "../ui/Icons.tsx";
import { Pills } from "../ui/Pills.tsx";
import { FormProblem, ProblemBanner } from "../ui/ProblemBanner.tsx";
import { Time, useNow } from "../ui/Time.tsx";
import { toast } from "../ui/Toaster.tsx";
import { Tooltip } from "../ui/Tooltip.tsx";
import { levelText } from "./GrantChips.tsx";
import { NODE_SCOPE, placeLabel, sameGrants, scopeOptions, type TokenGrant } from "./grants.ts";
import {
  draftsOfGrants,
  EXPIRIES,
  type Expiry,
  expiresAtOf,
  filledWith,
  grantedOn,
  grantsOfDrafts,
  holdsExactly,
  MAX_TOKEN_NAME,
  NO_LEVELS,
  type ScopeDraft,
  startDrafts,
  withScopeLevel,
} from "./tokenDraft.ts";
import { type GrantDirectory, type ScopeRole, useGrantDirectory } from "./useGrantDirectory.ts";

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
    <div className="flex flex-col gap-1.5 pointer-coarse:[&_button]:h-9">
      <span className="text-xs text-muted-foreground">Expires</span>
      <Pills label="Expires" value={expiry} choices={EXPIRIES} onChange={onExpiry} />
      {expiry === "never" ? (
        <p role="status" className="flex items-start gap-1.5 text-xs text-warning-foreground">
          <Icon name="alert" className="mt-0.5 size-3.5 shrink-0" />
          This token stays active until you revoke it.
        </p>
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
            className="pointer-coarse:h-10"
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

/** Show what Node read permits before an owner chooses it, never expand grants by default. */
function NodeReadHint({
  tokenId,
  pending,
  onAdd,
}: {
  readonly tokenId: string | null;
  readonly pending: boolean;
  readonly onAdd: () => void;
}) {
  const gate = useCapability(
    checkOf(tokenId, [{ scope: NODE_SCOPE, category: "node", level: "read" }]),
  );
  return (
    <div className="flex items-center gap-2 md:flex-col md:items-start md:border-t md:pt-3">
      <p className="text-xs text-pretty text-muted-foreground">
        Node read adds health, logs, activity and builds.
      </p>
      <Button
        size="sm"
        className="pointer-coarse:h-10"
        disabled={pending || !gate.allowed}
        onClick={onAdd}
      >
        <Icon name="plus" />
        Add Node read
      </Button>
    </div>
  );
}

const reachText = (draft: ScopeDraft) => {
  const held = grantedOn(draft);
  if (held.length === 0) return "No permissions yet";
  const first = held[0];
  return first !== undefined && held.length === 1
    ? levelText({ category: first, level: draft.levels[first] })
    : `${held.length} permissions`;
};

function ScopeRow({
  label,
  draft,
  selected,
  pending,
  onPick,
  onRemove,
}: {
  readonly label: string;
  readonly draft: ScopeDraft;
  readonly selected: boolean;
  readonly pending: boolean;
  readonly onPick: () => void;
  readonly onRemove: () => void;
}) {
  const empty = grantedOn(draft).length === 0;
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
            {reachText(draft)}
          </span>
        </button>
      </Tooltip>
      <Button
        variant="ghost"
        size="icon-xs"
        aria-label={`Remove ${label}`}
        disabled={pending}
        className="absolute top-1.5 right-1.5 text-muted-foreground pointer-coarse:size-10"
        onClick={onRemove}
      >
        <Icon name="close" />
      </Button>
    </div>
  );
}

function KeptRoles({
  directory,
  kept,
  pending,
  onRemove,
}: {
  readonly directory: GrantDirectory;
  readonly kept: ReadonlyArray<TokenGrant>;
  readonly pending: boolean;
  readonly onRemove: (index: number) => void;
}) {
  if (kept.length === 0) return null;
  return (
    <div className="flex flex-col gap-1.5 border-t border-border pt-3">
      <span className="text-xs text-muted-foreground">Roles kept</span>
      <div className="flex flex-wrap gap-1">
        {kept.map((grant, index) => {
          const place = placeLabel(directory.places, grant.scope);
          const what =
            "roleId" in grant ? directory.roleName(grant.scope, grant.roleId) : levelText(grant);
          return (
            <Badge
              key={
                "roleId" in grant
                  ? `${grant.scope}:${grant.roleId}`
                  : `${grant.scope}:${grant.category}`
              }
              tone="outline"
              className="max-w-full gap-1.5 pr-1"
            >
              <span className="truncate">{place}</span>
              <span className="text-muted-foreground">{what}</span>
              <button
                type="button"
                disabled={pending}
                aria-label={`Remove ${what} on ${place}`}
                className="inline-flex size-4 items-center justify-center rounded-sm text-muted-foreground focus-ring hover:bg-muted hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50"
                onClick={() => onRemove(index)}
              >
                <Icon name="close" className="size-3" />
              </button>
            </Badge>
          );
        })}
      </div>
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
  readonly drafts: ReadonlyArray<ScopeDraft>;
  readonly current: string | undefined;
  readonly pending: boolean;
  readonly onPick: (scope: string) => void;
  readonly onAdd: (scope: string) => void;
  readonly onRemove: (scope: string) => void;
}) {
  const taken = new Set(drafts.map((draft) => draft.scope));
  const free = directory.places.some((place) => !taken.has(place.scope));
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <span className="text-xs text-muted-foreground">Scopes</span>
      {drafts.length === 0 ? null : (
        <div
          role="group"
          aria-label="Scopes on this token"
          className="flex flex-col gap-1 md:max-h-72 md:overflow-y-auto"
        >
          {drafts.map((draft) => (
            <ScopeRow
              key={draft.scope}
              label={placeLabel(directory.places, draft.scope)}
              draft={draft}
              selected={draft.scope === current}
              pending={pending}
              onPick={() => onPick(draft.scope)}
              onRemove={() => onRemove(draft.scope)}
            />
          ))}
        </div>
      )}
      <Select
        aria-label="Add scope"
        className="w-full pointer-coarse:h-10"
        placeholder={free ? "Add a scope…" : "Every scope is added"}
        disabled={pending || !free}
        value=""
        options={scopeOptions(directory.places, taken)}
        onValueChange={onAdd}
      />
    </div>
  );
}

/** Fills the scope with one of the roles it lives under; one beyond this person's own access is off. */
function RoleFill({
  roles,
  draft,
  tokenId,
  onFill,
}: {
  readonly roles: ReadonlyArray<ScopeRole>;
  readonly draft: ScopeDraft;
  readonly tokenId: string | null;
  readonly onFill: (draft: ScopeDraft) => void;
}) {
  const gates = useCapabilities(
    roles.map((role) => checkOf(tokenId, grantsOfDrafts([filledWith(draft, role.levels)]))),
  );
  if (roles.length === 0) return null;
  const matched = roles.find((role) => holdsExactly(draft, role.levels))?.id ?? "";
  const choices = roles.map((role, at) => ({
    value: role.id,
    label: role.name,
    disabled: gates[at]?.allowed !== true,
  }));
  const fill = (id: string) => {
    const role = roles.find((each) => each.id === id);
    if (role !== undefined) onFill(filledWith(draft, role.levels));
  };
  return (
    <Select
      aria-label="Fill from role"
      className="h-7 w-40 shrink-0 max-sm:w-full pointer-coarse:h-10"
      placeholder="Fill from role…"
      value={matched}
      options={choices}
      onValueChange={fill}
    />
  );
}

function ScopePane({
  directory,
  draft,
  tokenId,
  onChange,
}: {
  readonly directory: GrantDirectory;
  readonly draft: ScopeDraft | undefined;
  readonly tokenId: string | null;
  readonly onChange: (draft: ScopeDraft) => void;
}) {
  const rows = matrixRows({ atNode: draft?.scope === NODE_SCOPE, nodeRow: true, noneAlways: true });
  const gateOf = useMatrixGates(rows, (category, level) =>
    draft === undefined || level === "none"
      ? null
      : checkOf(tokenId, [{ scope: draft.scope, category, level }]),
  );
  if (draft === undefined) {
    return (
      <div className="flex min-h-48 flex-1 items-center justify-center rounded-lg border border-dashed border-border p-6 text-center text-sm text-muted-foreground">
        Add a scope to pick its permissions.
      </div>
    );
  }
  const label = placeLabel(directory.places, draft.scope);
  return (
    <div className="flex min-w-0 flex-1 flex-col gap-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="min-w-0 text-xs wrap-anywhere text-muted-foreground">
          Permissions on <span className="font-medium text-foreground">{label}</span>
        </span>
        <RoleFill
          roles={directory.rolesOn(draft.scope)}
          draft={draft}
          tokenId={tokenId}
          onFill={onChange}
        />
      </div>
      <PermissionMatrix
        label={`Permissions on ${label}`}
        rows={rows}
        levels={draft.levels}
        gateOf={gateOf}
        onChange={(category, level) => onChange(withScopeLevel(draft, category, level))}
      />
    </div>
  );
}

interface Start {
  readonly name: string;
  readonly drafts: ReadonlyArray<ScopeDraft>;
  readonly kept: ReadonlyArray<TokenGrant>;
}

/** Why the form cannot be sent yet, or what sending it does: the footer always says one. */
interface Status {
  readonly ready: boolean;
  readonly text: string;
  readonly tone: "hint" | "denied" | "quiet";
}

const plural = (count: number, one: string) => `${count} ${one}${count === 1 ? "" : "s"}`;

const reachOf = (grants: ReadonlyArray<TokenGrant>, renameOnly: boolean): Status => {
  const scopes = new Set(grants.map((grant) => grant.scope)).size;
  const text = renameOnly
    ? "Only the name changes."
    : grants.length === 0
      ? "Removes every permission."
      : `${plural(grants.length, "permission")} on ${plural(scopes, "scope")}.`;
  return { ready: true, text, tone: "quiet" };
};

const hint = (text: string): Status => ({ ready: false, text, tone: "hint" });

const statusOf = ({
  token,
  name,
  grants,
  regranted,
  whole,
}: {
  readonly token: Token | null;
  readonly name: string;
  readonly grants: ReadonlyArray<TokenGrant>;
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
  return reachOf(grants, token !== null && !regranted);
};

const TONES: Readonly<Record<Status["tone"], string>> = {
  hint: "text-foreground",
  denied: "text-destructive",
  quiet: "text-muted-foreground",
};

function TokenFooter({
  save,
  cancel,
  pending,
  status,
  onClose,
  onSave,
}: {
  readonly save: string;
  readonly cancel: string;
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
      <div className="ml-auto flex items-center gap-2 max-sm:w-full max-sm:[&_button]:flex-1 pointer-coarse:[&_button]:h-10">
        <Button variant="ghost" disabled={pending} onClick={onClose}>
          {cancel}
        </Button>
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
  if (asked !== undefined) return { title: asked.title, save: "Approve", cancel: "Deny" };
  return token === null
    ? { title: "New token", save: "Create token", cancel: "Cancel" }
    : { title: `Edit ${token.name}`, save: "Save changes", cancel: "Cancel" };
};

/** What a new token starts as: read-only on `org`, or on the node without one. */
export const useNewToken = (org: string | null, name = "") => {
  const directory = useGrantDirectory();
  const onNode = useMe().node.node !== "none";
  const drafts = startDrafts(org ?? directory.orgs[0]?.id ?? null, onNode);
  return { directory, start: { name, drafts, kept: [] } };
};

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
  }) => void;
  readonly onClose: () => void;
}) {
  const now = useNow();
  const words = wordsOf(token, asked);
  // The form starts from what the token held when it opened, however the directory loads after.
  const [origin] = useState(start);
  const [name, setName] = useState(origin.name);
  const [expiry, setExpiry] = useState<Expiry>("30");
  const [drafts, setDrafts] = useState(origin.drafts);
  const [kept, setKept] = useState(origin.kept);
  const [picked, setPicked] = useState(origin.drafts[0]?.scope);
  const tokenId = token?.id ?? null;
  const grants: ReadonlyArray<TokenGrant> = [...grantsOfDrafts(drafts), ...kept];
  const regranted = !sameGrants(grants, [...grantsOfDrafts(origin.drafts), ...origin.kept]);
  const whole = useCapability(formCheckOf(tokenId, grants, regranted));
  const expiresAt = token === null ? expiresAtOf(expiry, now) : null;
  const status = statusOf({ token, name: name.trim(), grants, regranted, whole });
  const node = drafts.find((draft) => draft.scope === NODE_SCOPE);
  const offerNode =
    useMe().node.node !== "none" &&
    (node === undefined || node.levels.node === "none") &&
    !kept.some((grant) => grant.scope === NODE_SCOPE);
  const current = drafts.find((draft) => draft.scope === picked) ?? drafts[0];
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
          cancel={words.cancel}
          pending={pending}
          status={status}
          onClose={asked?.onDeny ?? onClose}
          onSave={() => onSubmit({ name: name.trim(), grants, expiresAt, regranted })}
        />
      }
    >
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
        <div className="flex flex-col gap-4 md:flex-row md:items-start">
          <div className="flex min-w-0 flex-col gap-2 md:w-60 md:shrink-0 md:gap-3">
            <ScopeList
              directory={directory}
              drafts={drafts}
              current={current?.scope}
              pending={pending}
              onPick={setPicked}
              onAdd={(scope) => {
                setDrafts([...drafts, { scope, levels: NO_LEVELS }]);
                setPicked(scope);
              }}
              onRemove={(scope) => setDrafts(drafts.filter((draft) => draft.scope !== scope))}
            />
            <KeptRoles
              directory={directory}
              kept={kept}
              pending={pending}
              onRemove={(index) => setKept((was) => was.filter((_, at) => at !== index))}
            />
            {offerNode ? (
              <NodeReadHint
                tokenId={tokenId}
                pending={pending}
                onAdd={() => {
                  const next = withScopeLevel(
                    node ?? { scope: NODE_SCOPE, levels: NO_LEVELS },
                    "node",
                    "read",
                  );
                  setDrafts(
                    node === undefined
                      ? [...drafts, next]
                      : drafts.map((draft) => (draft === node ? next : draft)),
                  );
                  setPicked(NODE_SCOPE);
                }}
              />
            ) : null}
          </div>
          <ScopePane
            directory={directory}
            draft={current}
            tokenId={tokenId}
            onChange={(next) =>
              setDrafts(drafts.map((draft) => (draft.scope === next.scope ? next : draft)))
            }
          />
        </div>
        <ProblemBanner error={directory.failure?.error ?? null} />
        <FormProblem error={error} />
      </div>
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
        <CopyField text={secret} what="Token" />
      </div>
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
  const { directory, start } = useNewToken(org);
  const mint = useMintToken();
  return (
    <TokenForm
      token={null}
      start={start}
      directory={directory}
      pending={mint.isPending}
      error={mint.error}
      onSubmit={({ name, grants, expiresAt }) =>
        mint.mutate(
          {
            name,
            grants: [...grants],
            ...(expiresAt === null ? {} : { expiresAt }),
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
  const drafted = draftsOfGrants(token.grants, directory.levelsOfRole);
  if (drafted.kept.length > 0 && directory.rolesLoading) {
    return (
      <Dialog open side="wide" onClose={onClose} title={`Edit ${token.name}`}>
        <p className="text-sm text-muted-foreground">Loading permissions…</p>
      </Dialog>
    );
  }
  return (
    <TokenForm
      token={token}
      start={{ name: token.name, ...drafted }}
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
