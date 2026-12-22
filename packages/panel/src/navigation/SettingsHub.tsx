import { useQuery } from "@tanstack/react-query";
import { ChevronRight, ChevronsUpDown, Download, LogOut, Palette } from "lucide-react";
import { useEffect, type ReactNode } from "react";

import { useSignOut } from "../api/auth.ts";
import { orgsQuery } from "../api/catalog.ts";
import type { Schemas } from "../api/client.ts";
import { useOfferedRelease } from "../api/system.ts";
import { Card } from "../ui/Card.tsx";
import { cn } from "../ui/cn.ts";
import { Page } from "../ui/Page.tsx";
import { FactLine } from "../ui/ScreenHeader.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from "../ui/shadcn/dropdown-menu.tsx";
import { Skeleton } from "../ui/shadcn/skeleton.tsx";
import { Spinner } from "../ui/shadcn/spinner.tsx";
import { palettes, usePalette } from "../ui/theme.ts";
import { Tile } from "../ui/Tile.tsx";
import { useInstall } from "./install.ts";
import { Link } from "./Link.tsx";
import { holdsOnNode } from "./me.ts";
import { PresenceLine, Release } from "./NodeStatus.tsx";
import { OrgChoices, useHasOrgChoices, useShownOrgMark } from "./OrgChoices.tsx";
import { parseRoute, resolvePath, useRoutePath } from "./router.ts";
import {
  ScopeLabel,
  settingsEntry,
  useSettingsNav,
  type Scope,
  type SettingsItem,
} from "./SettingsNav.tsx";
import { useShell } from "./shell.ts";
import { useShellDialog } from "./ShellDialogs.tsx";
import { ThemeChoices, ThemeSwatch } from "./ThemeMenu.tsx";

const CARD = "rounded-xl bg-card ring-1 ring-foreground/10";
const ROW =
  "flex min-h-13 w-full items-center gap-3 px-4 py-2 text-left text-sm font-medium focus-ring-inset active:bg-accent";

function Group({
  scope,
  name,
  children,
}: {
  readonly scope: Scope;
  readonly name: string | undefined;
  readonly children: ReactNode;
}) {
  const id = `settings-${scope}`;
  return (
    <section aria-labelledby={id} data-scope={scope}>
      <h2
        id={id}
        className="flex min-w-0 items-baseline gap-1.5 px-4 pb-2 text-xs font-normal text-muted-foreground"
      >
        <ScopeLabel scope={scope} name={name} />
      </h2>
      <Card>
        <ul className="divide-y divide-border/60">{children}</ul>
      </Card>
    </section>
  );
}

function ItemRow({ item, aside }: { readonly item: SettingsItem; readonly aside: ReactNode }) {
  const Glyph = item.icon;
  return (
    <li>
      <Link to={item.to} className={ROW}>
        <Tile>
          <Glyph />
        </Tile>
        <span className="min-w-0 flex-1 truncate">{item.label}</span>
        {aside}
        <ChevronRight aria-hidden className="size-4 shrink-0 text-muted-foreground" />
      </Link>
    </li>
  );
}

function Switcher({ org }: { readonly org: string | null }) {
  const { name, mark } = useShownOrgMark(org);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <button
            type="button"
            aria-label={`Switch organisation, ${name}`}
            className={cn(ROW, CARD)}
          />
        }
      >
        {mark}
        <span className="min-w-0 flex-1 truncate text-base font-semibold">{name}</span>
        <ChevronsUpDown aria-hidden className="size-4 shrink-0 text-muted-foreground" />
      </DropdownMenuTrigger>
      <DropdownMenuContent sideOffset={6}>
        <OrgChoices org={org} />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** The desktop's theme menu, as a row that names the theme in use. */
function ThemeRow() {
  const palette = usePalette();
  return (
    <li>
      <DropdownMenu>
        <DropdownMenuTrigger render={<button type="button" className={ROW} />}>
          <Tile>
            <Palette />
          </Tile>
          <span className="min-w-0 flex-1 truncate">Theme</span>
          <span className="flex shrink-0 items-center gap-2 text-sm font-normal text-muted-foreground">
            <ThemeSwatch palette={palette} />
            {palettes.find((each) => each.value === palette)?.label}
          </span>
          <ChevronsUpDown aria-hidden className="size-4 shrink-0 text-muted-foreground" />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" sideOffset={6} className="w-48">
          <ThemeChoices />
        </DropdownMenuContent>
      </DropdownMenu>
    </li>
  );
}

/** Offered only where the browser can install the panel and it is not already running installed. */
function InstallRow() {
  const install = useInstall();
  const openDialog = useShellDialog();
  if (install === null) return null;
  return (
    <li>
      <button
        type="button"
        aria-haspopup={install.kind === "ios" ? "dialog" : undefined}
        onClick={
          install.kind === "ios" ? () => openDialog({ kind: "install-help" }) : install.install
        }
        className={ROW}
      >
        <Tile>
          <Download />
        </Tile>
        <span className="min-w-0 flex-1 truncate">Install app</span>
      </button>
    </li>
  );
}

function SignOut() {
  const signOut = useSignOut();
  return (
    <button
      type="button"
      disabled={signOut.isPending}
      onClick={() => signOut.mutate()}
      className={cn(ROW, CARD, "text-destructive-foreground disabled:opacity-60")}
    >
      <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-destructive-surface [&_svg]:size-4.5">
        {signOut.isPending ? <Spinner /> : <LogOut aria-hidden />}
      </span>
      {signOut.isPending ? "Signing out…" : "Sign out"}
    </button>
  );
}

/** Keeps the groups' place while the node says what the person may open. */
function PendingGroups() {
  return (
    <div role="status">
      <span className="sr-only">Loading settings…</span>
      <Skeleton className="mb-2 ml-3 h-4 w-28" />
      <Skeleton className="h-65 rounded-xl" />
    </div>
  );
}

/** A phone's list of every setting: the organisation's, the node's and the person's own. */
function Hub({ me, org }: { readonly me: Schemas["Me"]; readonly org: string | null }) {
  const { groups, names } = useSettingsNav(me, org, true);
  const switches = useHasOrgChoices();
  const release = useOfferedRelease(holdsOnNode(me, "node.settings"));
  const asideOf = (item: SettingsItem) =>
    item.id === "node.system" && release !== null ? (
      <span className="min-w-0 truncate text-xs text-info-foreground">
        Update to {release.version}
      </span>
    ) : null;
  return (
    <Page title="Settings" phone={{ meta: me.person.username }}>
      <div className="mx-auto flex w-full max-w-184 flex-col gap-6">
        {switches ? <Switcher org={org} /> : null}
        {groups === null ? (
          <PendingGroups />
        ) : (
          <>
            {groups.map(({ scope, items }) => (
              <Group key={scope} scope={scope} name={names[scope]}>
                {items.map((item) => (
                  <ItemRow key={item.id} item={item} aside={asideOf(item)} />
                ))}
                {scope === "you" ? (
                  <>
                    <ThemeRow />
                    <InstallRow />
                  </>
                ) : null}
              </Group>
            ))}
            <SignOut />
          </>
        )}
        <p className="flex min-w-0 justify-center text-xs text-muted-foreground">
          <FactLine>
            <PresenceLine />
            <Release />
          </FactLine>
        </p>
      </div>
    </Page>
  );
}

/** The desktop lists settings in its sidebar, so there `/settings` gives way to the first of them. */
function FirstSetting({ me, org }: { readonly me: Schemas["Me"]; readonly org: string | null }) {
  const path = useRoutePath();
  // The organisation remembered from last time may no longer be theirs, so the list answers first.
  const waiting = useQuery(orgsQuery).isPending;
  // Someone may have moved on while this still shows.
  const to = waiting || parseRoute(path).page !== "settings" ? null : settingsEntry(me, org);
  // oxlint-disable-next-line alloco/no-unreasoned-state-sync -- swaps this address in the browser's history for the page it stands for.
  useEffect(() => {
    if (to !== null) resolvePath(path, to);
  }, [path, to]);
  return null;
}

export function SettingsHub(props: { readonly me: Schemas["Me"]; readonly org: string | null }) {
  return useShell() === "phone" ? <Hub {...props} /> : <FirstSetting {...props} />;
}
