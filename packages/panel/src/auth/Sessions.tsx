import { useQuery } from "@tanstack/react-query";

import { sessionsQuery, useRevokeSession, useSignOut } from "../api/auth.ts";
import type { Schemas } from "../api/client.ts";
import { Button } from "../ui/Button.tsx";
import { Card, CardHeader } from "../ui/Card.tsx";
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
    <Button size="sm" loading={signOut.isPending} onClick={() => signOut.mutate()}>
      Sign out
    </Button>
  ) : (
    <Button
      size="sm"
      variant="destructive"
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
    <p className="flex flex-wrap items-center gap-x-3 text-xs text-muted-foreground">
      {session.current ? (
        <span className="inline-flex items-center gap-1.5 font-medium text-success">
          <StatusDot tone="ok" />
          Current session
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
    <li className="flex items-center gap-3 px-4 py-3">
      <span className="grid size-10 shrink-0 place-items-center rounded-lg bg-muted text-muted-foreground">
        <Icon name={DEVICE_ICONS[device]} className="size-5" />
      </span>
      <div className="min-w-0 flex-1 space-y-0.5">
        <Tooltip content={session.userAgent} className="max-w-full">
          <p className="truncate text-sm font-semibold">{label}</p>
        </Tooltip>
        <Details session={session} />
        {session.ip === null ? null : (
          <p className="truncate font-mono text-xs text-muted-foreground/80">{session.ip}</p>
        )}
      </div>
      <SignOutButton session={session} />
    </li>
  );
}

function SessionList({ sessions }: { readonly sessions: ReadonlyArray<Session> }) {
  const current = sessions.filter((session) => session.current);
  const others = sessions.filter((session) => !session.current);
  return (
    <div>
      <ul className="divide-y">
        {current.map((session) => (
          <SessionRow key={session.id} session={session} />
        ))}
      </ul>
      {others.length === 0 ? null : (
        <section className="border-t">
          <h3 className="flex h-9 items-center bg-muted/25 px-4 text-xs font-medium text-muted-foreground tabular-nums">
            {others.length} other {others.length === 1 ? "session" : "sessions"}
          </h3>
          <ul className="divide-y border-t">
            {others.map((session) => (
              <SessionRow key={session.id} session={session} />
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}

export function Sessions() {
  const sessions = useQuery(sessionsQuery);
  return (
    <Card>
      <CardHeader
        title="Sessions"
        description="Devices and clients currently signed in to your account. Signing out a session ends it immediately."
      />
      <Loaded query={sessions} className="m-4">
        {({ sessions: list }) => <SessionList sessions={list} />}
      </Loaded>
    </Card>
  );
}
