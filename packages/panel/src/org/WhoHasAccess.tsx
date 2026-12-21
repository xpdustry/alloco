import { Permissions } from "@alloco/contract/pure";
import type { UseQueryResult } from "@tanstack/react-query";
import { Check, ChevronsUpDown, X } from "lucide-react";
import { type FocusEvent, type ReactNode, useEffect, useRef, useState } from "react";

import type { Schemas } from "../api/client.ts";
import { Link } from "../navigation/Link.tsx";
import { useNodeTabs } from "../navigation/me.ts";
import { paths } from "../navigation/router.ts";
import { Badge } from "../ui/Badge.tsx";
import { Button } from "../ui/Button.tsx";
import { Card, CardHeader } from "../ui/Card.tsx";
import { cn } from "../ui/cn.ts";
import { Disclosure } from "../ui/Disclosure.tsx";
import { EmptyState } from "../ui/EmptyState.tsx";
import { Select } from "../ui/Field.tsx";
import { flipIn } from "../ui/flipIn.ts";
import { Loaded } from "../ui/Loaded.tsx";
import { QuickFilter } from "../ui/QuickFilter.tsx";
import { Avatar, AvatarFallback } from "../ui/shadcn/avatar.tsx";
import { FoldSection, ROW, SectionCount, STICKY, TEXT, Twist } from "./FoldSection.tsx";
import {
  askableOn,
  type Filter,
  givingOf,
  grantsOf,
  isFiltering,
  matches,
  type Names,
  namesOf,
  nearestOf,
  alsoToDo,
  type Person,
  type Place,
  scopeOf,
  type Section,
  sectionsAt,
  tallyOf,
  peopleAt,
} from "./nearest.ts";
import { GrantRole, grantPhrase, KIND, nameIn, PersonAccess, roleName } from "./PersonAccess.tsx";
import { RoleIcon } from "./RoleAccess.tsx";
import { BUILT_IN_ROLES } from "./roles.ts";
import { useFolds } from "./useFolds.ts";

type Permission = Permissions.PermissionId;

/** How many people a section lists at a time. */
const BATCH = 20;

const ANYTHING = "any";

function Face({ name }: { readonly name: string }) {
  return (
    <Avatar size="sm">
      <AvatarFallback className="text-2xs">{name.slice(0, 2).toUpperCase()}</AvatarFallback>
    </Avatar>
  );
}

interface Arranged {
  readonly total: number;
  readonly matched: number;
  readonly found: ReadonlyArray<{
    readonly section: Section;
    readonly people: ReadonlyArray<Person>;
  }>;
  readonly isOpen: (section: Section) => boolean;
}

/** Everyone in their section, and those of them the filter keeps. */
const arrange = (
  list: Schemas["MembershipList"],
  target: Place,
  filter: Filter,
  open: (section: Section, nearest: string | undefined) => boolean,
): Arranged => {
  const people = peopleAt(list, target);
  const sections = sectionsAt(people, target);
  const found = sections.map((section) => ({
    section,
    people: section.people.filter((person) => matches(person, filter)),
  }));
  const nearest = nearestOf(sections);
  return {
    total: people.length,
    matched: found.reduce((sum, each) => sum + each.people.length, 0),
    found,
    isOpen: (section) => open(section, nearest),
  };
};

/** A section the filter leaves: everyone in it the filter keeps, and those of them listed so far. */
interface Group {
  readonly section: Section;
  readonly people: ReadonlyArray<Person>;
  readonly listed: ReadonlyArray<Person>;
}

/** Each section the filter leaves, with its people a batch at a time. */
const groupsOf = (
  { found }: Arranged,
  filtering: boolean,
  limits: ReadonlyMap<string, number>,
): ReadonlyArray<Group> =>
  found
    .filter(({ people }) => !filtering || people.length > 0)
    .map(({ section, people }) => ({
      section,
      people,
      listed: people.slice(0, limits.get(section.id) ?? BATCH),
    }));

const sectionKey = (section: Section) => `section:${section.id}`;
const personKey = (person: Person) => `person:${person.person.id}`;

interface Props {
  readonly title: ReactNode;
  readonly target: Place;
  readonly query: UseQueryResult<Schemas["MembershipList"]>;
  readonly me: string | undefined;
  readonly actions?: ReactNode;
  /** Holds this role somewhere listed, as the Roles page links to it; cleared by `onRole`. */
  readonly role?: string | null;
  readonly onRole?: (role: string | null) => void;
  /** The organisation only runs recipes: some of what is held does nothing here. */
  readonly recipesOnly?: boolean | undefined;
  /** The place is a server running a custom image: deleting it takes more than deleting servers. */
  readonly customImage?: boolean | undefined;
}

const CAVEAT = "border-b px-4 py-2 text-xs text-muted-foreground";

/** What the list cannot say by itself of who can do `can` here. */
function Caveats({
  can,
  also,
  recipesOnly,
}: {
  readonly can: Permission | null;
  readonly also: ReadonlyArray<Permission>;
  readonly recipesOnly: boolean;
}) {
  if (can === null) return null;
  return (
    <>
      {recipesOnly && Permissions.RECIPES_ONLY_REFUSED.has(can) ? (
        <p className={CAVEAT}>
          This organisation runs recipes only, so nobody can do this here yet.
        </p>
      ) : null}
      {also.length > 0 ? (
        <p className={CAVEAT}>
          This server runs a custom image, so deleting it also takes{" "}
          {also.map((each) => `“${Permissions.permissionOf(each).label}”`).join(" and ")}. Only
          people with both are listed.
        </p>
      ) : null}
    </>
  );
}

/**
 * Who has access to a place, nearest first: one row per person, under the nearest place that gives
 * them access. Opening someone shows where they were added, where it changes, then what all of it
 * comes to here. The people who run the node are the node's to list.
 */
export function WhoHasAccess({
  title,
  target,
  query,
  me,
  actions,
  role = null,
  onRole,
  recipesOnly = false,
  customImage = false,
}: Props) {
  const here = scopeOf(target);
  const list = query.data;
  const [text, setText] = useState("");
  const [can, setCan] = useState<Permission | null>(null);
  const [limits, setLimits] = useState<ReadonlyMap<string, number>>(new Map());
  const [shown, setShown] = useState<ReadonlySet<string>>(new Set());
  const tools = useRef<HTMLDivElement>(null);
  const also = alsoToDo(can, customImage);
  const filter: Filter = { text, can, role, also };
  const filtering = isFiltering(filter);
  const folds = useFolds(filtering ? JSON.stringify([text.trim(), can, role]) : null);

  // At rest only the nearest section with anyone in it is open; a filter opens all it finds.
  const arranged =
    list === undefined
      ? undefined
      : arrange(list, target, filter, (section, nearest) =>
          folds.isOpen(section.id, section.id === nearest),
        );
  const groups = arranged === undefined ? [] : groupsOf(arranged, filtering, limits);

  return (
    <Card className="@container">
      <CardHeader
        title={title}
        count={
          arranged === undefined
            ? undefined
            : filtering
              ? `${arranged.matched} of ${arranged.total}`
              : arranged.total
        }
        actions={actions}
        // A project's or a server's has a third action: beside the title, it leaves no room on a phone.
        stack={target.kind === "project" || target.kind === "unit"}
      />
      <div ref={tools} className="flex flex-wrap items-center gap-2 border-b px-4 py-2.5">
        <QuickFilter
          label="Find a person or role"
          className="min-w-36 flex-1 @max-md:basis-full"
          value={text}
          onChange={setText}
        />
        <Select
          aria-label="Who can"
          className="touch-target w-64 max-w-full max-md:h-10 @max-md:w-full"
          value={can ?? ANYTHING}
          options={[
            { value: ANYTHING, label: "Any permission" },
            ...Permissions.GROUPS.flatMap((group) => {
              const options = askableOn(target)
                .map((id) => Permissions.permissionOf(id))
                .filter((each) => each.group === group.id)
                .map((each) => ({
                  value: each.id,
                  label: target.kind === "unit" ? each.onServer : each.label,
                }));
              return options.length === 0 ? [] : [{ group: group.label, options }];
            }),
          ]}
          onValueChange={(next) =>
            setCan(next === ANYTHING || !Permissions.isPermissionId(next) ? null : next)
          }
        />
        {role === null ? null : (
          <RoleChip
            role={role}
            named={list?.roles}
            onClear={() => {
              onRole?.(null);
              // The chip goes with what it asked for: typing is where a filter goes next.
              tools.current?.querySelector("input")?.focus();
            }}
          />
        )}
      </div>
      <Caveats can={can} also={also} recipesOnly={recipesOnly} />
      <Loaded query={query} className="m-4">
        {(data) =>
          arranged === undefined ? null : filtering && arranged.matched === 0 ? (
            <EmptyState icon="users" title="Nobody matches" className="py-8" />
          ) : (
            <AccessList
              groups={groups}
              target={target}
              here={here}
              names={namesOf(data)}
              me={me}
              can={can}
              role={role}
              filtering={filtering}
              isOpen={arranged.isOpen}
              shown={shown}
              named={data.roles}
              recipesOnly={recipesOnly}
              onFold={(section) => folds.fold(section.id)}
              onShow={(person) => setShown(flipIn(shown, person))}
              onMore={(section) =>
                setLimits(
                  new Map(limits).set(section.id, (limits.get(section.id) ?? BATCH) + BATCH),
                )
              }
            />
          )
        }
      </Loaded>
      {target.kind === "node" ? null : <NodeAccessNote />}
    </Card>
  );
}

/** Who is left out of the list, and where to see them for whoever may. */
function NodeAccessNote() {
  const linked = useNodeTabs().includes("people");
  return (
    <p className="flex flex-wrap items-center gap-x-2 border-t px-4 py-2.5 text-xs text-muted-foreground">
      Access given through the node is not listed here.
      {linked ? (
        <Link
          to={paths.node("people")}
          className="touch-target rounded-sm font-medium text-foreground underline underline-offset-2 focus-ring"
        >
          See node access
        </Link>
      ) : null}
    </p>
  );
}

interface ListProps {
  readonly groups: ReadonlyArray<Group>;
  readonly target: Place;
  readonly here: string;
  readonly names: Names;
  readonly me: string | undefined;
  readonly can: Permission | null;
  readonly role: string | null;
  readonly filtering: boolean;
  readonly isOpen: (section: Section) => boolean;
  readonly shown: ReadonlySet<string>;
  readonly named: Schemas["MembershipList"]["roles"];
  readonly recipesOnly: boolean;
  readonly onFold: (section: Section) => void;
  readonly onShow: (person: string) => void;
  readonly onMore: (section: Section) => void;
}

/** Where focus goes for a moment without leaving the row that opened it. */
const AWAY = '[role="dialog"], [role="alertdialog"], [role="menu"]';

/**
 * Where focus goes once `lost` has left the list: the person now in its place in its section,
 * else the last one left there, else the section's heading, else the first heading.
 */
const heirOf = (
  before: ReadonlyArray<string>,
  now: ReadonlyArray<string>,
  lost: string,
): string | undefined => {
  const heading = before
    .slice(0, before.indexOf(lost))
    .findLast((key) => key.startsWith("section:"));
  const under = (keys: ReadonlyArray<string>) => {
    const start = heading === undefined ? -1 : keys.indexOf(heading);
    if (start === -1) return [];
    const end = keys.findIndex((key, index) => index > start && key.startsWith("section:"));
    return keys.slice(start + 1, end === -1 ? undefined : end);
  };
  const place = under(before).indexOf(lost);
  const left = under(now);
  return (
    left[place] ??
    left.at(-1) ??
    (heading !== undefined && now.includes(heading) ? heading : now[0])
  );
};

/**
 * Keeps focus in the list while what it shows changes under it. When the row or view that held
 * it goes, focus moves to the person now in its place rather than to the page; when something
 * inside a person's view goes, back to their row. Focus that leaves for a dialog or menu opened
 * from a row still counts as that row's, as it comes back there.
 */
const useKeptFocus = (keys: ReadonlyArray<string>) => {
  const root = useRef<HTMLDivElement>(null);
  const holder = useRef<string | null>(null);
  const before = useRef(keys);
  const wanted = useRef<string | null>(null);
  // oxlint-disable-next-line alloco/no-unreasoned-state-sync -- keeps DOM focus in step with the rows: when what held it leaves the page, the row now in its place takes it.
  useEffect(() => {
    const was = before.current;
    before.current = keys;
    const row = (key: string) => root.current?.querySelector<HTMLElement>(`[data-row="${key}"]`);
    const asked = wanted.current;
    wanted.current = null;
    if (asked !== null) row(asked)?.focus();
    const lost = holder.current;
    if (asked !== null || lost === null) return undefined;
    const heir = keys.includes(lost) ? lost : heirOf(was, keys, lost);
    const restore = () => {
      const active = document.activeElement;
      if (active !== null && active !== document.body && active.isConnected) return;
      if (heir !== undefined) row(heir)?.focus();
    };
    restore();
    // A dialog that goes with its row hands focus back a frame later, to nothing.
    const frame = requestAnimationFrame(restore);
    return () => cancelAnimationFrame(frame);
  });
  return {
    root,
    /** Focus `key` once it is drawn. */
    focusLater: (key: string) => {
      wanted.current = key;
    },
    // React hands these on from the portals a row opens, too: only the list's own count.
    onFocus: (event: FocusEvent<HTMLElement>) => {
      if (!event.currentTarget.contains(event.target)) return;
      const at = event.target.closest<HTMLElement>("[data-holds], [data-row]");
      holder.current = at?.dataset["holds"] ?? at?.dataset["row"] ?? null;
    },
    onBlur: (event: FocusEvent<HTMLElement>) => {
      if (event.target.isConnected && !event.currentTarget.contains(event.target)) return;
      const next = event.relatedTarget;
      if (next instanceof Element && (root.current?.contains(next) || next.closest(AWAY))) return;
      // Taken from the page with what held it, rather than moved away: it is still theirs.
      if (next === null && !event.target.isConnected) return;
      holder.current = null;
    },
  };
};

/**
 * The sections and the people in them, each a heading over a list of people. A heading stays in
 * reach while its people scroll by, and folds them from anywhere. Ordinary tab order: every
 * heading and person is a button.
 */
function AccessList({ groups, isOpen, onMore, ...props }: ListProps) {
  const keys = groups.flatMap(({ section, listed }) => [
    sectionKey(section),
    ...(isOpen(section) ? listed.map(personKey) : []),
  ]);
  const kept = useKeptFocus(keys);
  const anyone = groups.some((group) => group.people.length > 0);
  return (
    <div
      ref={kept.root}
      className="flex flex-col p-1.5"
      onFocus={kept.onFocus}
      onBlur={kept.onBlur}
    >
      {groups.map((group) => (
        <SectionGroup
          key={group.section.id}
          group={group}
          open={isOpen(group.section)}
          anyone={anyone}
          groups={groups}
          onMore={() => {
            const next = group.people[group.listed.length];
            if (next !== undefined) kept.focusLater(personKey(next));
            onMore(group.section);
          }}
          {...props}
        />
      ))}
    </div>
  );
}

/**
 * A section: its heading, sticky and the fold, then its people. Shut, the heading tallies what is
 * in it; with nobody in it, it has nothing to fold and says so beneath.
 */
function SectionGroup({
  group,
  open,
  anyone,
  groups,
  target,
  names,
  filtering,
  onFold,
  onMore,
  ...props
}: Omit<ListProps, "groups" | "isOpen" | "onMore"> & {
  readonly group: Group;
  readonly open: boolean;
  /** Whether any section has someone in it. */
  readonly anyone: boolean;
  readonly groups: ReadonlyArray<Group>;
  readonly onMore: () => void;
}) {
  const { section, people, listed } = group;
  const label = sectionLabel(section, names);
  // On a phone a server's page keeps its own header stuck above the tabs.
  const below = target.kind === "unit" && "max-md:top-24";
  if (section.people.length === 0) {
    return (
      <div>
        <h3 data-row={sectionKey(section)} className={cn(STICKY, below, ROW, "cursor-default")}>
          <span aria-hidden className="w-6 shrink-0" />
          <span className={cn(TEXT, "flex-1 font-medium wrap-anywhere")}>{label}</span>
          <SectionCount kept={0} total={0} filtering={filtering} />
        </h3>
        <p className="py-1.5 pr-3 pl-8 text-xs text-muted-foreground">
          Nobody was added here.
          {anyone ? " Everyone below has access from above." : null}
        </p>
      </div>
    );
  }
  return (
    <FoldSection
      id={sectionKey(section)}
      label={label}
      kept={people.length}
      total={section.people.length}
      filtering={filtering}
      open={open}
      onFold={() => onFold(section)}
      className={cn(below)}
      beside={
        <>
          {section.kind === "above" && section.place !== null ? (
            <span className="text-xs text-muted-foreground">{KIND[section.place.kind]}</span>
          ) : null}
          {open ? null : (
            <Tallies section={section} groups={groups} target={target} names={names} />
          )}
        </>
      }
    >
      <ul aria-label={label}>
        {listed.map((person) => (
          <PersonItem
            key={person.person.id}
            person={person}
            target={target}
            names={names}
            {...props}
          />
        ))}
      </ul>
      {people.length > listed.length ? (
        <div className="flex flex-wrap items-center gap-x-3 py-1 pr-2 pl-8">
          <span className="text-xs text-muted-foreground">
            Showing {listed.length} of {people.length}
          </span>
          <Button
            variant="ghost"
            size="sm"
            data-row={`more:${section.id}`}
            className="pointer-coarse:min-h-10"
            onClick={onMore}
          >
            Show {Math.min(BATCH, people.length - listed.length)} more
            <ChevronsUpDown aria-hidden className="size-3.5 text-muted-foreground" />
          </Button>
        </div>
      ) : null}
    </FoldSection>
  );
}

/** One person: their row opens onto where they were added and what it comes to here. */
function PersonItem({
  person,
  target,
  here,
  names,
  me,
  can,
  role,
  shown,
  named,
  recipesOnly,
  onShow,
}: Omit<ListProps, "groups" | "isOpen" | "onMore" | "onFold" | "filtering"> & {
  readonly person: Person;
}) {
  const open = shown.has(person.person.id);
  return (
    <Disclosure.Root
      render={<li data-holds={personKey(person)} />}
      open={open}
      onOpenChange={() => onShow(person.person.id)}
    >
      <Disclosure.Trigger data-row={personKey(person)} className={cn(ROW, "pl-6 max-md:pl-2")}>
        <span className="flex shrink-0 items-center pr-1.5">
          <Face name={person.person.username} />
        </span>
        <span
          className={cn(TEXT, "flex flex-1 flex-wrap items-center gap-x-2 gap-y-0.5 max-md:py-2")}
        >
          <span className="min-w-0 font-medium wrap-anywhere">{person.person.username}</span>
          {person.person.id === me ? <Badge tone="outline">You</Badge> : null}
          {person.person.disabled ? <Badge tone="danger">Disabled</Badge> : null}
          <span className="flex min-w-0 basis-full items-center gap-1.5 text-xs text-muted-foreground @md:ml-auto @md:basis-auto @md:justify-end">
            <PersonSummary person={person} here={here} can={can} role={role} names={names} />
          </span>
        </span>
        <span className="flex w-6 shrink-0 items-center justify-center">
          <Twist open={open} />
        </span>
      </Disclosure.Trigger>
      <Disclosure.Panel>
        <PersonAccess
          person={person}
          target={target}
          here={here}
          names={names}
          named={named}
          me={me}
          can={can}
          recipesOnly={recipesOnly}
        />
      </Disclosure.Panel>
    </Disclosure.Root>
  );
}

/** The role the Roles page asked for, shown until cleared. */
function RoleChip({
  role,
  named,
  onClear,
}: {
  readonly role: string;
  readonly named: Schemas["MembershipList"]["roles"] | undefined;
  readonly onClear: () => void;
}) {
  const name =
    named?.find((each) => each.id === role)?.name ??
    BUILT_IN_ROLES.find((each) => each.id === role)?.name ??
    "Custom role";
  return (
    <Button
      variant="outline"
      size="toolbar"
      aria-label={`Show every role, not only ${name}`}
      onClick={onClear}
    >
      <RoleIcon id={role} className="size-3.5 text-muted-foreground" />
      <span className="max-w-40 truncate">{name}</span>
      <X aria-hidden />
    </Button>
  );
}

const sectionLabel = (section: Section, names: Names) => {
  if (section.kind === "here") return "Added here";
  if (section.kind === "part" || section.place === null) return "Only part of it";
  return section.place.kind === "node" ? "From this node" : `From ${nameIn(names, section.id)}`;
};

/** What a shut section holds, each fact its own: roles by count, or the parts held. */
function Tallies({
  section,
  groups,
  target,
  names,
}: {
  readonly section: Section;
  readonly groups: ReadonlyArray<Group>;
  readonly target: Place;
  readonly names: Names;
}) {
  const people = groups.find((each) => each.section.id === section.id)?.people ?? section.people;
  const tallies = tallyOf({ ...section, people }, target);
  const roleNames = new Map(
    people.flatMap((person) =>
      grantsOf(person).map((grant) => [grant.membership.roleId, roleName(grant)]),
    ),
  );
  return (
    <span className="flex min-w-0 flex-wrap items-baseline gap-x-2.5 text-xs text-muted-foreground @max-md:basis-full">
      {tallies.map(({ key, count }) => (
        <span key={key} className="min-w-0 wrap-anywhere">
          {section.kind === "part"
            ? `${nameIn(names, key)} ${count}`
            : `${count} ${roleNames.get(key) ?? "Custom role"}`}
        </span>
      ))}
    </span>
  );
}

/** How a row says what someone holds: the role that gives it, or where they can do what was asked. */
function PersonSummary({
  person,
  here,
  can,
  role,
  names,
}: {
  readonly person: Person;
  readonly here: string;
  readonly can: Permission | null;
  /** The role asked for: the grant that holds it leads. */
  readonly role: string | null;
  readonly names: Names;
}) {
  if (can !== null) {
    const giving = givingOf(person, can);
    return (
      <>
        <Check aria-hidden className="size-3.5 shrink-0 text-success" />
        <span className="min-w-0 truncate text-foreground">
          {giving.map((grant) => grantPhrase(grant, here, names)).join(", ")}
        </span>
      </>
    );
  }
  const all = grantsOf(person);
  const lead = all.find((grant) => grant.membership.roleId === role) ?? all[0];
  const others = all.filter((grant) => grant !== lead);
  if (lead === undefined) return null;
  return (
    <>
      <GrantRole grant={lead} />
      <span className="min-w-0 truncate text-foreground">
        {person.reaching.includes(lead) ? roleName(lead) : grantPhrase(lead, here, names)}
      </span>
      {others.length === 0 ? null : (
        <span className="shrink-0">
          +{others.length}
          <span className="sr-only"> more {others.length === 1 ? "place" : "places"}</span>
        </span>
      )}
    </>
  );
}
