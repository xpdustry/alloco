import { Permissions, TokenExtension } from "@alloco/contract/pure";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { tokensQuery, useUpdateToken } from "../api/auth.ts";
import { useCapabilities } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import { failureOf } from "../api/remote.ts";
import { Link } from "../navigation/Link.tsx";
import { useMe } from "../navigation/me.ts";
import {
  navigate,
  paths,
  useLeaveGuard,
  useRoutePath,
  useRouteSearch,
} from "../navigation/router.ts";
import { metaOf } from "../navigation/routes.ts";
import { ScopeLabel } from "../navigation/SettingsNav.tsx";
import { useShell } from "../navigation/shell.ts";
import { SectionBand } from "../org/FoldSection.tsx";
import { Badge } from "../ui/Badge.tsx";
import { Button } from "../ui/Button.tsx";
import { cn } from "../ui/cn.ts";
import { ConfirmDialog } from "../ui/ConfirmDialog.tsx";
import { CopyValue } from "../ui/CopyValue.tsx";
import { DialogCancel } from "../ui/DialogCancel.tsx";
import { Disclosure } from "../ui/Disclosure.tsx";
import { EmptyState } from "../ui/EmptyState.tsx";
import { FieldRow, WideRow } from "../ui/FieldRow.tsx";
import { FoldGlyph } from "../ui/FoldGlyph.tsx";
import { Group } from "../ui/Group.tsx";
import { Icon, type IconName } from "../ui/Icons.tsx";
import { Loaded } from "../ui/Loaded.tsx";
import { Page } from "../ui/Page.tsx";
import { ProblemBanner } from "../ui/ProblemBanner.tsx";
import { FactLine } from "../ui/ScreenHeader.tsx";
import { Checkbox } from "../ui/shadcn/checkbox.tsx";
import { Time, useNow } from "../ui/Time.tsx";
import { toast } from "../ui/Toaster.tsx";
import { ExtendTokenDialog } from "./ExtendTokenDialog.tsx";
import {
  type Bringer,
  changesOf,
  type Choice,
  comingWith,
  grantsAfter,
  groundOf,
  placeOf,
  repicked,
  type Row,
  rowsOf,
  slotOf,
  UNTOUCHED,
} from "./extension.ts";
import { GrantChips, permissionLabel } from "./GrantChips.tsx";
import { placeLabel, sortGrants } from "./grants.ts";
import { IdRow } from "./IdRow.tsx";
import { EditTokenDialog } from "./TokenDialog.tsx";
import { isLive, RevokeDialog, TokenState } from "./Tokens.tsx";
import { type GrantDirectory, useGrantDirectory } from "./useGrantDirectory.ts";

type Token = Schemas["AgentToken"];

function Gone({
  icon,
  title,
  children,
}: {
  readonly icon: IconName;
  readonly title: string;
  readonly children: string;
}) {
  return (
    <EmptyState
      icon={icon}
      title={title}
      className="py-16"
      action={
        <Link to={paths.account} className="text-sm underline">
          Go to your tokens
        </Link>
      }
    >
      {children}
    </EmptyState>
  );
}

/** The link's `?reason=`: whoever made the link wrote it, so it is set apart and never styled as ours. */
function NoteFromLink({ reason }: { readonly reason: string }) {
  return (
    <figure className="flex flex-col gap-1.5 rounded-md border border-dashed border-border px-3 py-2.5">
      <figcaption className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        <Icon name="link" className="size-3.5" />
        Note from link
        <span className="rounded border border-border px-1.5 text-2xs">Not written by alloco</span>
      </figcaption>
      <blockquote className="font-mono text-xs break-words whitespace-pre-wrap text-foreground/90">
        “{reason}”
      </blockquote>
    </figure>
  );
}

/** "Comes with “Send console commands”": why a row the link did not name is there. */
const comesWith = (asked: ReadonlyArray<Permissions.PermissionId>, scope: string) =>
  `Comes with ${asked.map((id) => `“${permissionLabel(id, scope)}”`).join(" and ")}`;

/** Says what brings a locked row along. */
type SayBringer = (by: Bringer) => string;

function ChangeRow({
  row,
  place,
  say,
  onPick,
}: {
  readonly row: Row;
  readonly place: string;
  readonly say: SayBringer;
  readonly onPick: (picked: boolean) => void;
}) {
  const { addition } = row.change;
  const permission = Permissions.permissionOf(addition.permission);
  const label = permissionLabel(addition.permission, addition.scope);
  const what = `${label} on ${place}`;
  const muted = row.kind === "held" || row.kind === "above";
  const by = row.kind === "add" ? row.by : null;
  return (
    <li
      className={cn(
        "flex items-start gap-3 px-4 py-2.5",
        row.kind === "add" && !row.picked && "opacity-60",
      )}
    >
      <Checkbox
        aria-label={what}
        className={cn(
          "mt-0.5 data-disabled:cursor-not-allowed data-disabled:opacity-50",
          row.kind === "held" &&
            "data-checked:border-border data-checked:bg-muted data-checked:text-muted-foreground dark:data-checked:bg-muted",
        )}
        checked={row.kind === "add" ? row.picked : row.kind === "held"}
        disabled={row.kind !== "add" || by !== null}
        onCheckedChange={(checked) => onPick(checked)}
      />
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
          <span
            className={cn(
              "flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1",
              muted && "opacity-60",
            )}
          >
            <span className="text-sm font-medium">{label}</span>
          </span>
          {row.kind === "held" ? (
            <Badge tone="success">
              <Icon name="check" />
              Already granted
            </Badge>
          ) : null}
          {row.kind === "above" ? (
            <Badge tone="warning">
              <Icon name="lock" />
              Above your access
            </Badge>
          ) : null}
        </div>
        {by === null ? null : (
          <span className="flex items-center gap-1 text-xs text-muted-foreground">
            <Icon name="lock" className="size-3 shrink-0" />
            {say(by)}
          </span>
        )}
        {comingWith(row).length > 0 ? (
          <span className="text-xs text-muted-foreground">
            {comesWith(comingWith(row), addition.scope)}
          </span>
        ) : null}
        {row.kind === "add" && permission.warns !== null ? (
          <span className="text-xs text-warning-foreground">{permission.warns}</span>
        ) : null}
        {row.kind === "add" && row.change.state === "unknown" ? (
          <span className="text-xs text-muted-foreground">
            The token's role here may already give this.
          </span>
        ) : null}
        {row.kind === "above" ? (
          <span className="text-xs text-muted-foreground">
            Your account doesn't have this permission.
          </span>
        ) : null}
      </div>
    </li>
  );
}

const plural = (count: number) => `${count} permission${count === 1 ? "" : "s"}`;

const rank = (row: Row) => Permissions.PERMISSION_IDS.indexOf(row.change.addition.permission);

/**
 * The rows by place, then by the catalog's groups in its order, so a role's worth reads as the
 * outline does rather than as one long list. Places in the directory's order.
 */
const laidOut = (directory: GrantDirectory, rows: ReadonlyArray<Row>) => {
  const byPlace = Map.groupBy(
    sortGrants(
      directory.places,
      rows.map((row) => ({ scope: row.change.addition.scope, row })),
    ),
    (entry) => entry.scope,
  );
  return [...byPlace].map(([scope, entries]) => ({
    scope,
    // Until the lists answer, a place missing from them is neither found nor unknown: its ID.
    label: directory.placed(scope)
      ? placeLabel(directory.places, scope)
      : scope.slice(scope.indexOf(":") + 1),
    groups: Permissions.GROUPS.flatMap((group) => {
      const inGroup = entries
        .map((entry) => entry.row)
        .filter(
          (row) => Permissions.permissionOf(row.change.addition.permission).group === group.id,
        )
        .toSorted((a, b) => rank(a) - rank(b));
      return inGroup.length === 0 ? [] : [{ id: group.id, label: group.label, rows: inGroup }];
    }),
  }));
};

type ChangeGroup = ReturnType<typeof laidOut>[number]["groups"][number];

/** Past this many rows, a page runs long on a phone. */
const LONG = 6;

/**
 * Whether `group` starts folded: on a phone, where the page runs long and its place has more than
 * one group, unless anything in it warns, which stays in view above the button.
 */
const foldsOnPhone = (long: boolean, groups: ReadonlyArray<ChangeGroup>, group: ChangeGroup) =>
  long &&
  groups.length > 1 &&
  !group.rows.some(
    (row) => Permissions.permissionOf(row.change.addition.permission).warns !== null,
  );

/**
 * One catalog group of a place's changes. A whole role asked for runs long on a phone: there a
 * group starts folded, saying how much of it is picked.
 */
function GroupChanges({
  group,
  place,
  folded,
  say,
  onPick,
}: {
  readonly group: ChangeGroup;
  readonly place: string;
  readonly folded: boolean;
  readonly say: SayBringer;
  readonly onPick: (row: Row, picked: boolean) => void;
}) {
  const picked = group.rows.filter((row) => row.kind === "add" && row.picked).length;
  return (
    <Disclosure.Root defaultOpen={!folded} className="border-t border-border/60">
      <Disclosure.Trigger className="group flex min-h-9 w-full items-center gap-2 px-4 py-1.5 text-left text-xs text-muted-foreground focus-ring-inset transition-colors hover:bg-accent/40 hover:text-foreground pointer-coarse:min-h-11">
        <span className="min-w-0 flex-1 truncate font-medium">{group.label}</span>
        <span className="tabular-nums">
          {picked} of {group.rows.length} picked
        </span>
        <FoldGlyph />
      </Disclosure.Trigger>
      <Disclosure.Panel className="border-t border-border/60">
        <ul aria-label={group.label} className="divide-y divide-border/60">
          {group.rows.map((row) => (
            <ChangeRow
              key={slotOf(row.change.addition)}
              row={row}
              place={place}
              say={say}
              onPick={(next) => onPick(row, next)}
            />
          ))}
        </ul>
      </Disclosure.Panel>
    </Disclosure.Root>
  );
}

/** One place's requested changes, under its catalog groups. */
function PlaceChanges({
  label,
  groups,
  long,
  say,
  onPick,
}: {
  readonly label: string;
  readonly groups: ReadonlyArray<ChangeGroup>;
  /** The page lists more rows than a phone shows at once. */
  readonly long: boolean;
  readonly say: SayBringer;
  readonly onPick: (row: Row, picked: boolean) => void;
}) {
  const phone = useShell() === "phone";
  return (
    <div data-place={label} className="not-first:border-t">
      <SectionBand label={label} />
      {groups.map((group) => (
        <GroupChanges
          key={group.id}
          group={group}
          place={label}
          folded={phone && foldsOnPhone(long, groups, group)}
          say={say}
          onPick={onPick}
        />
      ))}
    </div>
  );
}

function ExtensionCard({
  token,
  extension,
  directory,
}: {
  readonly token: Token;
  readonly extension: TokenExtension.Extension;
  readonly directory: GrantDirectory;
}) {
  const me = useMe();
  const update = useUpdateToken();
  const [choice, setChoice] = useState<Choice>(UNTOUCHED);
  const ground = groundOf(token.grants, directory.permissionsOfRole, (scope) =>
    placeOf(directory.places, scope),
  );
  const changes = changesOf(ground, extension.add);
  const asked = changes.filter((change) => change.state !== "held");
  const gates = useCapabilities(
    asked.map(({ addition }) => ({
      action: "token.update",
      targets: { resource: token.id, grants: [{ ...addition }] },
    })),
  );
  // Until the page knows what holds each place, it cannot tell what a pick brings along there.
  const placed = changes.every((change) => directory.placed(change.addition.scope));
  const rows = rowsOf(
    ground,
    changes,
    (change) => {
      if (!placed) return "checking";
      if (change.state === "held") return "held";
      // Until the roles are read, what the token holds through one is not known yet.
      if (change.state === "unknown" && directory.rolesLoading) return "checking";
      const gate = gates[asked.indexOf(change)];
      if (gate?.allowed === true) return "add";
      return gate?.state === "denied" ? "above" : "checking";
    },
    choice.unpicked,
  );
  const picked = rows.flatMap((row) => (row.kind === "add" && row.picked ? [row.change] : []));
  // What one row says depends on the others: none is sent while any is still unsure.
  const checking = rows.some((row) => row.kind === "checking");
  const unread = placed ? null : directory.unplaced;
  // One Try again checks again every row whose check failed.
  const unchecked = failureOf(gates.flatMap((gate) => (gate.state === "failed" ? [gate] : [])));
  const say = ({ change: { addition }, from }: Bringer) => {
    const what = `“${permissionLabel(addition.permission, addition.scope)}”`;
    const where = placeLabel(directory.places, addition.scope);
    return from === "here" ? `Comes with ${what} here` : `Comes with ${what} on ${where}`;
  };
  // Coming back would tick them all again, and add more than the person meant to: a request that is
  // still on its way can be refused, so it asks then too.
  const leave = useLeaveGuard(choice.unpicked.size > 0);
  const done = () => {
    leave.release();
    navigate(paths.token(token.id), { replace: true });
  };
  return (
    <>
      <Group
        icon="key"
        title={
          <span className="min-w-0">
            Add permissions to <span className="font-mono">{token.name}</span>?
          </span>
        }
        description={
          <FactLine>
            <span>
              Owner <span className="text-foreground">{me.person.username}</span>
            </span>
            <span className="inline-flex gap-1">
              Expires
              {token.expiresAt === null ? (
                <span className="text-foreground">never</span>
              ) : (
                <Time at={token.expiresAt} className="text-foreground" />
              )}
            </span>
          </FactLine>
        }
      >
        <WideRow className="border-b">
          {extension.reason === null ? null : <NoteFromLink reason={extension.reason} />}
          {unread === null ? null : (
            <ProblemBanner
              error={unread.error}
              title="Couldn't load where these places sit"
              hint="Nothing can be picked until they load."
              onRetry={unread.retry}
            />
          )}
          {unchecked === null ? null : (
            <ProblemBanner
              error={unchecked.error}
              title="Couldn't check what you can give"
              hint="Nothing can be picked until it is checked."
              onRetry={unchecked.retry}
            />
          )}
        </WideRow>
        <section aria-label="Requested changes" inert={update.isPending}>
          {laidOut(directory, rows).map((place) => (
            <PlaceChanges
              key={place.scope}
              label={place.label}
              groups={place.groups}
              long={rows.length > LONG}
              say={say}
              onPick={(row, next) =>
                setChoice((was) => repicked(ground, rows, was, row.change, next))
              }
            />
          ))}
        </section>
        <footer className="flex flex-col gap-3 border-t px-4 py-3.5">
          <ProblemBanner error={update.error} />
          <div className="flex flex-wrap items-center justify-end gap-x-2 gap-y-3 phone:[&_button]:grow">
            <p className="mr-auto text-xs text-muted-foreground tabular-nums phone:basis-full">
              {picked.length} selected. Bounded by your own access.
            </p>
            <DialogCancel disabled={update.isPending} onClick={done} />
            <Button
              variant="default"
              loading={update.isPending}
              disabled={picked.length === 0 || checking}
              onClick={() =>
                update.mutate(
                  {
                    tokenId: token.id,
                    update: { grants: [...grantsAfter(token.grants, rows)] },
                  },
                  {
                    onSuccess: () => {
                      toast("success", `Updated ${token.name}`);
                      done();
                    },
                  },
                )
              }
            >
              {picked.length === 0 ? "Add permissions" : `Add ${plural(picked.length)}`}
            </Button>
          </div>
        </footer>
      </Group>
      <Group icon="shield" title="Current permissions">
        <WideRow>
          <GrantChips directory={directory} grants={token.grants} all />
        </WideRow>
      </Group>
      {leave.asking ? (
        <ConfirmDialog
          title="Leave without adding permissions?"
          confirmLabel="Leave"
          cancelLabel="Keep choosing"
          pending={false}
          onConfirm={leave.discard}
          onClose={leave.keep}
        >
          <p>Nothing was added. The ones you unticked will be ticked again next time.</p>
        </ConfirmDialog>
      ) : null}
    </>
  );
}

function TokenCard({
  token,
  directory,
}: {
  readonly token: Token;
  readonly directory: GrantDirectory;
}) {
  const now = useNow();
  const [asking, setAsking] = useState<"edit" | "extend" | "revoke" | null>(null);
  const live = isLive(token, now);
  return (
    <Group
      icon="bot"
      title="Agent token"
      actions={
        live ? (
          <>
            <Button onClick={() => setAsking("edit")}>
              <Icon name="edit" />
              Edit
            </Button>
            <Button variant="destructive" onClick={() => setAsking("revoke")}>
              <Icon name="trash" />
              Revoke
            </Button>
          </>
        ) : (
          <>
            <TokenState token={token} />
            {/* Expired, it lets nobody in, but stays listed until it is revoked. */}
            {token.revokedAt === null ? (
              <Button variant="destructive" onClick={() => setAsking("revoke")}>
                <Icon name="trash" />
                Revoke
              </Button>
            ) : null}
          </>
        )
      }
    >
      <FieldRow label="Created" value={<Time at={token.createdAt} />} />
      <FieldRow
        label="Last used"
        value={token.lastUsedAt === null ? "Never used" : <Time at={token.lastUsedAt} />}
      />
      <FieldRow
        label="Expires"
        value={
          <span className="inline-flex flex-wrap items-center gap-x-2">
            {token.expiresAt === null ? "Never" : <Time at={token.expiresAt} />}
            {live && token.expiresAt !== null ? (
              <Button size="xs" onClick={() => setAsking("extend")}>
                Extend
              </Button>
            ) : null}
          </span>
        }
      />
      <WideRow>
        <span className="text-sm font-medium">Permissions</span>
        <GrantChips
          directory={directory}
          grants={token.grants}
          followsOwner={token.followsOwner}
          all
        />
      </WideRow>
      {asking === "edit" ? <EditTokenDialog token={token} onClose={() => setAsking(null)} /> : null}
      {asking === "extend" ? (
        <ExtendTokenDialog token={token} onClose={() => setAsking(null)} />
      ) : null}
      {asking === "revoke" ? <RevokeDialog token={token} onClose={() => setAsking(null)} /> : null}
    </Group>
  );
}

/**
 * One of the person's tokens. With `?add=…`, the stateless link an agent's 403 points its owner to:
 * nothing is granted until the owner confirms here.
 */
export function TokenPage({ token: tokenId }: { readonly token: string }) {
  const { username } = useMe().person;
  const tokens = useQuery(tokensQuery);
  const path = useRoutePath();
  const search = useRouteSearch();
  const asked = new URLSearchParams(search).has("add");
  // Asked to add, it reads where each place sits afresh: one created since must not look unknown.
  const directory = useGrantDirectory({ fresh: asked });
  const now = useNow();
  const extension = asked ? TokenExtension.parse(path, search) : undefined;
  const token = tokens.data?.tokens.find((each) => each.id === tokenId);
  return (
    <Page
      title={token?.name ?? "Agent token"}
      description={token ? <CopyValue text={token.id} what="Token ID" long="unfold" /> : undefined}
      scope="you"
      eyebrow={<ScopeLabel scope="you" name={username} />}
      up={metaOf({ page: "token", token: tokenId }).parent}
      width="form"
      phone={{ meta: "Agent token" }}
    >
      <Loaded query={tokens}>
        {({ tokens: list }) => {
          const found = list.find((each) => each.id === tokenId);
          if (asked && extension === undefined) {
            return (
              <Gone icon="alert" title="This permission link isn't valid">
                Ask the sender for a new one.
              </Gone>
            );
          }
          if (found === undefined) {
            return (
              <Gone icon="key" title="Token not found">
                It isn't one of your tokens. Sign in as its owner to update it.
              </Gone>
            );
          }
          if (extension !== undefined && !isLive(found, now)) {
            return (
              <Gone icon="key" title={`${found.name} is no longer active`}>
                It was revoked or has expired, so nothing can be added.
              </Gone>
            );
          }
          if (extension !== undefined && found.followsOwner) {
            return (
              <Gone icon="key" title={`${found.name} already has your access`}>
                It follows your account, so there is nothing to add.
              </Gone>
            );
          }
          if (extension !== undefined) {
            return <ExtensionCard token={found} extension={extension} directory={directory} />;
          }
          return <TokenCard token={found} directory={directory} />;
        }}
      </Loaded>
      {token ? <IdRow id={token.id} what="Token ID" /> : null}
    </Page>
  );
}
