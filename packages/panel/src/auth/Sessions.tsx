import { useQuery } from "@tanstack/react-query";

import { sessionsQuery, useRevokeSession, useSignOut } from "../api/auth.ts";
import type { Schemas } from "../api/client.ts";
import { Button } from "../ui/Button.tsx";
import { Card, CardHeader } from "../ui/Card.tsx";
import { CopyableValue } from "../ui/CopyButton.tsx";
import { Icon, type IconName } from "../ui/Icons.tsx";
import { Loaded } from "../ui/Loaded.tsx";
import { StatusDot } from "../ui/StatusDot.tsx";
import { Time } from "../ui/Time.tsx";
import { Tooltip } from "../ui/Tooltip.tsx";
import { type Device, parseUserAgent } from "./userAgent.ts";

type Session = Schemas["Session"];

const DEVICE_ICONS: Record<Device, IconName> = {
  desktop: "monitor",
  mobile: "smartphone",
  cli: "terminal",
  unknown: "globe",
};

function SignOutButton({ session }: { readonly session: Session }) {
  const revoke = useRevokeSession();
  const signOut = useSignOut();
  return session.current ? (
    <Button
      size="sm"
      className="pointer-coarse:h-10"
      loading={signOut.isPending}
      onClick={() => signOut.mutate()}
    >
      Sign out
    </Button>
  ) : (
    <Button
      size="sm"
      className="pointer-coarse:h-10"
      loading={revoke.isPending}
      onClick={() => revoke.mutate(session.id)}
    >
      Sign out
    </Button>
  );
}

/** Shows "Active" only after last_seen_at advances past sign-in. */
function Details({ session }: { readonly session: Session }) {
  const active = !session.current && session.lastSeenAt !== session.createdAt;
  return (
    <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
      {session.current ? (
        <span className="inline-flex items-center gap-1.5 font-medium text-success-foreground">
          <StatusDot tone="ok" />
          Current
        </span>
      ) : null}
      {active ? (
        <span>
          Last active <Time at={session.lastSeenAt} />
        </span>
      ) : null}
      <span>
        Signed in <Time at={session.createdAt} />
      </span>
    </p>
  );
}

function SessionRow({ session }: { readonly session: Session }) {
  const { label, device } = parseUserAgent(session.userAgent);
  return (
    <li className="flex items-center gap-3 px-4 py-2.5">
      <span className="grid size-9 shrink-0 place-items-center rounded-lg bg-muted/50 text-muted-foreground">
        <Icon name={DEVICE_ICONS[device]} className="size-4" />
      </span>
      <div className="flex min-w-0 flex-1 flex-col items-start gap-0.5 @2xl:grid @2xl:grid-cols-2 @2xl:items-center @2xl:gap-x-4">
        <Tooltip content={session.userAgent} className="max-w-full">
          <p className="truncate text-sm font-semibold">{label}</p>
        </Tooltip>
        <div className="@2xl:col-start-1 @2xl:row-start-2">
          <Details session={session} />
        </div>
        {session.ip === null ? null : (
          <div className="max-w-full min-w-0 @2xl:col-start-2 @2xl:row-span-2 @2xl:row-start-1">
            <CopyableValue
              truncate
              text={session.ip}
              what="IP address"
              className="text-muted-foreground"
            />
          </div>
        )}
      </div>
      <SignOutButton session={session} />
    </li>
  );
}

function SessionList({ sessions }: { readonly sessions: ReadonlyArray<Session> }) {
  return (
    <ul className="@container divide-y">
      {sessions
        .toSorted((a, b) => Number(b.current) - Number(a.current))
        .map((session) => (
          <SessionRow key={session.id} session={session} />
        ))}
    </ul>
  );
}

export function Sessions() {
  const sessions = useQuery(sessionsQuery);
  return (
    <Card>
      <CardHeader title="Sessions" count={sessions.data?.sessions.length} />
      <Loaded query={sessions} className="m-4">
        {({ sessions: list }) => <SessionList sessions={list} />}
      </Loaded>
    </Card>
  );
}
