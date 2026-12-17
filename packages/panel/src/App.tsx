import { useQuery } from "@tanstack/react-query";
import { lazy, Suspense, type ReactNode } from "react";

import { eyesOf, meQuery, untilViewEnds } from "./api/auth.ts";
import { whileFailing } from "./api/queryClient.ts";
import { SignIn } from "./auth/SignIn.tsx";
import { useRoute, type Route } from "./navigation/router.ts";
import { Shell } from "./navigation/Shell.tsx";
import { ProblemBanner } from "./ui/ProblemBanner.tsx";
import { Spinner } from "./ui/shadcn/spinner.tsx";
import { TooltipProvider } from "./ui/shadcn/tooltip.tsx";
import { Toaster } from "./ui/Toaster.tsx";

const Bootstrap = lazy(() =>
  import("./auth/Bootstrap.tsx").then((module) => ({ default: module.Bootstrap })),
);
const InviteSignUp = lazy(() =>
  import("./auth/Invite.tsx").then((module) => ({ default: module.InviteSignUp })),
);

const DOORWAYS = new Map<Route["page"], () => ReactNode>([
  ["bootstrap", () => <Bootstrap />],
  ["invite", () => <InviteSignUp />],
]);

function Doorways() {
  const route = useRoute();
  return <Suspense>{(DOORWAYS.get(route.page) ?? (() => <SignIn />))()}</Suspense>;
}

/**
 * Only a 401 ends the session (returning null). Other failures keep the mounted shell, mark the
 * page offline, and retry with backoff.
 */
function Gate() {
  const me = useQuery({
    ...meQuery,
    refetchInterval: (query) => whileFailing(query) || untilViewEnds(query.state.data),
    // A view runs out in a hidden tab too.
    refetchIntervalInBackground: true,
  });
  if (me.data === undefined && me.isPending) {
    return (
      <main className="grid min-h-svh place-items-center">
        <Spinner className="size-5 text-muted-foreground" />
      </main>
    );
  }
  if (me.data === undefined) {
    return (
      <main className="grid min-h-svh place-items-center px-4">
        <ProblemBanner
          className="w-full max-w-md"
          error={me.error}
          onRetry={() => void me.refetch()}
        />
      </main>
    );
  }
  return me.data === null ? <Doorways /> : <Shell key={eyesOf(me.data)} me={me.data} />;
}

export function App() {
  return (
    <TooltipProvider>
      <Gate />
      <Toaster />
    </TooltipProvider>
  );
}
