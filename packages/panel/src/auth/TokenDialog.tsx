import { useState } from "react";

import { useMintToken, useUpdateToken } from "../api/auth.ts";
import { useCapabilities, useCapability } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import { matrixRows } from "../org/grid.ts";
import { PermissionMatrix, useMatrixGates } from "../org/PermissionMatrix.tsx";
import { Badge } from "../ui/Badge.tsx";
import { Button } from "../ui/Button.tsx";
import { cn } from "../ui/cn.ts";
import { CopyButton } from "../ui/CopyButton.tsx";
import { Dialog } from "../ui/Dialog.tsx";
import { Field, Input, Select } from "../ui/Field.tsx";
import { Icon } from "../ui/Icons.tsx";
import { Pills } from "../ui/Pills.tsx";
import { ProblemBanner } from "../ui/ProblemBanner.tsx";
import { useNow } from "../ui/Time.tsx";
import { toast } from "../ui/Toaster.tsx";
import { Tooltip } from "../ui/Tooltip.tsx";
import { levelText } from "./GrantChips.tsx";
import { NODE_SCOPE, placeLabel, sameGrants, scopeOptions, type TokenGrant } from "./grants.ts";
import {
  draftsOfGrants,
  EXPIRIES,
  type Expiry,
  expiresAtOf,
  grantedOn,
  grantsOfDrafts,
  moveScope,
  NO_LEVELS,
  PRESETS,
  type PresetId,
  presetDrafts,
  type ScopeDraft,
  tomorrowOf,
  withScopeLevel,
} from "./tokenDraft.ts";
import { type GrantDirectory, useGrantDirectory } from "./useGrantDirectory.ts";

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

const ABOVE = "Above your access.";

function ScopeTabs({
  directory,
  drafts,
  active,
  canAdd,
  onPick,
  onAdd,
}: {
  readonly directory: GrantDirectory;
  readonly drafts: ReadonlyArray<ScopeDraft>;
  readonly active: number;
  readonly canAdd: boolean;
  readonly onPick: (index: number) => void;
  readonly onAdd: () => void;
}) {
  return (
    <div role="group" aria-label="Scopes on this token" className="flex flex-wrap gap-1">
      {drafts.map((draft, index) => {
        const label = placeLabel(directory.places, draft.scope);
        return (
          <Tooltip key={draft.scope} content={label} className="max-w-full min-w-0">
            <button
              type="button"
              aria-pressed={index === active}
              className={cn(
                "inline-flex h-7 max-w-56 min-w-0 items-center gap-1.5 rounded-md border px-2 text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring",
                index === active
                  ? "border-foreground/40 bg-muted text-foreground"
                  : "border-border text-muted-foreground hover:bg-muted/60 hover:text-foreground",
              )}
              onClick={() => onPick(index)}
            >
              <span className="truncate">{label}</span>
              <span className="font-mono text-2xs text-muted-foreground tabular-nums">
                {grantedOn(draft).length}
              </span>
            </button>
          </Tooltip>
        );
      })}
      <button
        type="button"
        disabled={!canAdd}
        className="inline-flex h-7 items-center gap-1 rounded-md border border-dashed border-border px-2 text-xs text-muted-foreground outline-none hover:bg-muted/60 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
        onClick={onAdd}
      >
        <Icon name="plus" className="size-3" />
        Add scope
      </button>
    </div>
  );
}

function Summary({
  directory,
  drafts,
  kept,
  pending,
  onRemoveKept,
}: {
  readonly directory: GrantDirectory;
  readonly drafts: ReadonlyArray<ScopeDraft>;
  readonly kept: ReadonlyArray<TokenGrant>;
  readonly pending: boolean;
  readonly onRemoveKept: (index: number) => void;
}) {
  return (
    <dl aria-label="What this token can do" className="flex flex-col gap-1.5 text-xs">
      {drafts.map((draft) => {
        const held = grantedOn(draft);
        return (
          <div key={draft.scope} className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
            <dt className="font-medium break-words">{placeLabel(directory.places, draft.scope)}</dt>
            <dd className="flex min-w-0 flex-wrap gap-1 text-muted-foreground">
              {held.length === 0
                ? "Nothing yet"
                : held.map((category) => (
                    <Badge key={category} tone="outline">
                      {levelText({ category, level: draft.levels[category] })}
                    </Badge>
                  ))}
            </dd>
          </div>
        );
      })}
      {kept.length === 0 ? null : (
        <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
          <dt className="font-medium">Roles kept</dt>
          <dd className="flex min-w-0 flex-wrap items-center gap-1">
            {kept.map((grant, index) => {
              const place = placeLabel(directory.places, grant.scope);
              const what =
                "roleId" in grant
                  ? directory.roleName(grant.scope, grant.roleId)
                  : levelText(grant);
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
                    className="inline-flex size-4 items-center justify-center rounded-sm text-muted-foreground outline-none hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
                    onClick={() => onRemoveKept(index)}
                  >
                    <Icon name="close" className="size-3" />
                  </button>
                </Badge>
              );
            })}
          </dd>
        </div>
      )}
    </dl>
  );
}

function ExpiryField({
  expiry,
  day,
  now,
  onExpiry,
  onDay,
}: {
  readonly expiry: Expiry;
  readonly day: string;
  readonly now: number;
  readonly onExpiry: (expiry: Expiry) => void;
  readonly onDay: (day: string) => void;
}) {
  return (
    <div className="flex flex-col gap-1.5">
      <span className="text-xs text-muted-foreground">Expires</span>
      <div className="flex flex-wrap items-center gap-2">
        <Pills label="Expires" value={expiry} choices={EXPIRIES} onChange={onExpiry} />
        {expiry === "custom" ? (
          <Input
            type="date"
            aria-label="Expiry date"
            className="h-7 w-36"
            min={tomorrowOf(now)}
            value={day}
            onChange={(event) => onDay(event.target.value)}
          />
        ) : null}
      </div>
    </div>
  );
}

/** The presets this person can hand out: one beyond their own access, or with no place to act on, is off. */
function PresetField({
  preset,
  org,
  tokenId,
  directory,
  onPreset,
}: {
  readonly preset: PresetId;
  readonly org: string | null;
  readonly tokenId: string | null;
  readonly directory: GrantDirectory;
  readonly onPreset: (preset: PresetId, drafts: ReadonlyArray<ScopeDraft> | undefined) => void;
}) {
  const offered = PRESETS.map((each) => ({
    ...each,
    drafts: each.id === "custom" ? undefined : presetDrafts(each.id, org),
  }));
  const gates = useCapabilities(
    offered.map((each) => checkOf(tokenId, grantsOfDrafts(each.drafts ?? []))),
  );
  const fits = (at: number) => {
    const scope = offered[at]?.drafts?.[0]?.scope;
    return (
      scope !== undefined &&
      directory.places.some((place) => place.scope === scope) &&
      gates[at]?.allowed === true
    );
  };
  return (
    <div className="flex flex-col gap-1.5">
      <span className="text-xs text-muted-foreground">Preset</span>
      <Pills
        label="Preset"
        value={preset}
        choices={offered.map((each, at) => ({
          value: each.id,
          label: each.label,
          disabled: each.id !== "custom" && !fits(at),
        }))}
        onChange={(next) => onPreset(next, offered.find((each) => each.id === next)?.drafts)}
      />
    </div>
  );
}

function ScopeEditor({
  directory,
  drafts,
  active,
  tokenId,
  pending,
  onDrafts,
  onPick,
}: {
  readonly directory: GrantDirectory;
  readonly drafts: ReadonlyArray<ScopeDraft>;
  readonly active: number;
  readonly tokenId: string | null;
  readonly pending: boolean;
  readonly onDrafts: (drafts: ReadonlyArray<ScopeDraft>) => void;
  readonly onPick: (index: number) => void;
}) {
  const current = drafts[active];
  const rows = matrixRows({
    atNode: current?.scope === NODE_SCOPE,
    nodeRow: true,
    noneAlways: true,
  });
  const gateOf = useMatrixGates(rows, (category, level) =>
    current === undefined || level === "none"
      ? null
      : checkOf(tokenId, [{ scope: current.scope, category, level }]),
  );
  const taken = new Set(drafts.map((draft) => draft.scope));
  const free = directory.places.find((place) => !taken.has(place.scope));
  const change = (next: (draft: ScopeDraft) => ScopeDraft) =>
    onDrafts(drafts.map((each, at) => (at === active ? next(each) : each)));
  return (
    <div className="flex flex-col gap-2">
      <ScopeTabs
        directory={directory}
        drafts={drafts}
        active={active}
        canAdd={free !== undefined && !pending}
        onPick={onPick}
        onAdd={() => {
          if (free === undefined) return;
          onDrafts([...drafts, { scope: free.scope, levels: NO_LEVELS }]);
          onPick(drafts.length);
        }}
      />
      {current === undefined ? (
        <p className="text-sm text-muted-foreground">Add a scope to pick permissions.</p>
      ) : (
        <>
          <div className="flex items-center gap-1.5">
            <Select
              aria-label="Applies to"
              className="w-auto min-w-0 flex-1"
              disabled={pending}
              value={current.scope}
              options={scopeOptions(
                directory.places,
                new Set(drafts.filter((_, at) => at !== active).map((each) => each.scope)),
              )}
              onValueChange={(scope) => change((each) => moveScope(each, scope))}
            />
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="Remove this scope"
              disabled={pending}
              onClick={() => {
                onDrafts(drafts.filter((_, at) => at !== active));
                onPick(Math.max(0, active - 1));
              }}
            >
              <Icon name="trash" />
            </Button>
          </div>
          <PermissionMatrix
            label={`Permissions on ${placeLabel(directory.places, current.scope)}`}
            rows={rows}
            levels={current.levels}
            gateOf={gateOf}
            onChange={(category, level) => change((each) => withScopeLevel(each, category, level))}
          />
        </>
      )}
    </div>
  );
}

interface Start {
  readonly name: string;
  readonly preset: PresetId;
  readonly drafts: ReadonlyArray<ScopeDraft>;
  readonly kept: ReadonlyArray<TokenGrant>;
}

const readyOf = ({
  token,
  name,
  grants,
  regranted,
  expiresAt,
}: {
  readonly token: Token | null;
  readonly name: string;
  readonly grants: ReadonlyArray<TokenGrant>;
  readonly regranted: boolean;
  readonly expiresAt: string | null;
}) => {
  if (name === "") return false;
  if (token === null) return grants.length > 0 && expiresAt !== null;
  return name !== token.name || regranted;
};

function TokenBasics({
  creating,
  name,
  expiry,
  day,
  now,
  pending,
  onName,
  onExpiry,
  onDay,
}: {
  readonly creating: boolean;
  readonly name: string;
  readonly expiry: Expiry;
  readonly day: string;
  readonly now: number;
  readonly pending: boolean;
  readonly onName: (name: string) => void;
  readonly onExpiry: (expiry: Expiry) => void;
  readonly onDay: (day: string) => void;
}) {
  return (
    <div className="flex flex-wrap items-start gap-4">
      <Field label="Name" className="min-w-40 flex-1">
        {(id) => (
          <Input
            id={id}
            value={name}
            placeholder="claude-sandbox"
            autoComplete="off"
            disabled={pending}
            onChange={(event) => onName(event.target.value)}
          />
        )}
      </Field>
      {creating ? (
        <ExpiryField expiry={expiry} day={day} now={now} onExpiry={onExpiry} onDay={onDay} />
      ) : null}
    </div>
  );
}

function TokenFooter({
  creating,
  pending,
  ready,
  onClose,
  onSave,
}: {
  readonly creating: boolean;
  readonly pending: boolean;
  readonly ready: boolean;
  readonly onClose: () => void;
  readonly onSave: () => void;
}) {
  return (
    <>
      <span className="mr-auto flex items-center gap-1.5 text-xs text-muted-foreground">
        <Icon name="shield" className="size-3.5 shrink-0" />
        Bounded by your own access.
      </span>
      <div className="ml-auto flex items-center gap-2">
        <Button variant="ghost" disabled={pending} onClick={onClose}>
          Cancel
        </Button>
        <Button variant="default" loading={pending} disabled={!ready} onClick={onSave}>
          {creating ? "Create token" : "Save"}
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

function TokenForm({
  token,
  org,
  start,
  directory,
  pending,
  error,
  onSubmit,
  onClose,
}: {
  /** The token being edited; `null` while minting a new one. */
  readonly token: Token | null;
  readonly org: string | null;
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
  // The form starts from what the token held when it opened, however the directory loads after.
  const [origin] = useState(start);
  const [name, setName] = useState(origin.name);
  const [expiry, setExpiry] = useState<Expiry>("30");
  const [day, setDay] = useState("");
  const [preset, setPreset] = useState(origin.preset);
  const [drafts, setDrafts] = useState(origin.drafts);
  const [kept, setKept] = useState(origin.kept);
  const [picked, setPicked] = useState(0);
  const tokenId = token?.id ?? null;
  const grants: ReadonlyArray<TokenGrant> = [...grantsOfDrafts(drafts), ...kept];
  const regranted = !sameGrants(grants, [...grantsOfDrafts(origin.drafts), ...origin.kept]);
  const checkingGrants = token === null || regranted;
  const whole = useCapability(formCheckOf(tokenId, grants, regranted));
  const expiresAt = token === null ? expiresAtOf(expiry, day, now) : null;
  const ready =
    whole.allowed && readyOf({ token, name: name.trim(), grants, regranted, expiresAt });
  return (
    <Dialog
      open
      onClose={onClose}
      title={token === null ? "New token" : `Edit ${token.name}`}
      dismissible={!pending}
      footer={
        <TokenFooter
          creating={token === null}
          pending={pending}
          ready={ready}
          onClose={onClose}
          onSave={() => onSubmit({ name: name.trim(), grants, expiresAt, regranted })}
        />
      }
    >
      <div className="grid gap-4 pb-2">
        <TokenBasics
          creating={token === null}
          name={name}
          expiry={expiry}
          day={day}
          now={now}
          pending={pending}
          onName={setName}
          onExpiry={setExpiry}
          onDay={setDay}
        />
        <PresetField
          preset={preset}
          org={org}
          tokenId={tokenId}
          directory={directory}
          onPreset={(next, chosen) => {
            setPreset(next);
            if (chosen === undefined) return;
            setDrafts(chosen);
            setKept([]);
            setPicked(0);
          }}
        />
        <ScopeEditor
          directory={directory}
          drafts={drafts}
          active={Math.min(picked, drafts.length - 1)}
          tokenId={tokenId}
          pending={pending}
          onDrafts={(next) => {
            setDrafts(next);
            setPreset("custom");
          }}
          onPick={setPicked}
        />
        <Summary
          directory={directory}
          drafts={drafts}
          kept={kept}
          pending={pending}
          onRemoveKept={(index) => {
            setKept((was) => was.filter((_, at) => at !== index));
            setPreset("custom");
          }}
        />
        {whole.state === "denied" && checkingGrants && grants.length > 0 ? (
          <p className="text-xs text-destructive">{ABOVE}</p>
        ) : null}
        <ProblemBanner error={directory.failure?.error ?? null} />
        <ProblemBanner error={error} />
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
        <div className="flex items-center gap-2 rounded-md border border-border bg-background p-2">
          <code className="min-w-0 flex-1 font-mono text-xs break-all select-all">{secret}</code>
          <CopyButton text={secret} what="Token">
            Copy
          </CopyButton>
        </div>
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
  const directory = useGrantDirectory();
  const mint = useMintToken();
  const home = org ?? directory.orgs[0]?.id ?? null;
  const viewer = presetDrafts("viewer", home);
  return (
    <TokenForm
      token={null}
      org={home}
      start={{
        name: "",
        preset: viewer === undefined ? "custom" : "viewer",
        drafts: viewer ?? [],
        kept: [],
      }}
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
      <Dialog open onClose={onClose} title={`Edit ${token.name}`}>
        <p className="text-sm text-muted-foreground">Loading permissions…</p>
      </Dialog>
    );
  }
  return (
    <TokenForm
      token={token}
      org={directory.orgs[0]?.id ?? null}
      start={{ name: token.name, preset: "custom", ...drafted }}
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
