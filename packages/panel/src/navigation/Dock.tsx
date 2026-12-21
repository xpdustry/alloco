import { Activity, BookOpen, Layers, Search, Settings, type LucideIcon } from "lucide-react";
import type { CSSProperties } from "react";

import type { Schemas } from "../api/client.ts";
import { useOfferedRelease } from "../api/system.ts";
import { Link, opensElsewhere } from "./Link.tsx";
import { holdsOnNode } from "./me.ts";
import { paths, type Route } from "./router.ts";
import { metaOf, type Root } from "./routes.ts";
import { useServerJump } from "./ServerJump.tsx";

interface Destination {
  readonly root: Root;
  readonly label: string;
  readonly icon: LucideIcon;
  readonly to: string;
}

const destinationsOf = (org: string | null, waiting: boolean): ReadonlyArray<Destination> => [
  { root: "fleet", label: "Fleet", icon: Layers, to: org === null ? "/" : paths.home(org) },
  // Activity is an organisation's: someone in none has nothing to see there.
  ...(org === null && !waiting
    ? []
    : [
        {
          root: "activity",
          label: "Activity",
          icon: Activity,
          to: org === null ? "/" : paths.history(org),
        } as const,
      ]),
  { root: "recipes", label: "Recipes", icon: BookOpen, to: paths.recipes },
  { root: "settings", label: "Settings", icon: Settings, to: paths.settings },
];

/** Tells the pill's highlight where to stand (dock.css). */
export const placeOf = (
  at: number,
  count: number,
): CSSProperties & Readonly<Record<"--at" | "--count", number>> => ({
  "--at": at,
  "--count": count,
});

/**
 * The phone's one dock, the same on every screen. It makes way for a screen that marks itself
 * `data-dockless` because it needs the bottom edge, for the keyboard and for the unsaved changes pill.
 */
export function Dock({
  me,
  org,
  route,
  waiting,
  onTop,
}: {
  readonly me: Schemas["Me"];
  readonly org: string | null;
  readonly route: Route;
  /** The organisations are still loading, so its places are drawn before their links work. */
  readonly waiting: boolean;
  /** Scrolls the screen on show back to its top. */
  readonly onTop: () => void;
}) {
  const jump = useServerJump();
  const update = useOfferedRelease(holdsOnNode(me, "node.settings")) !== null;
  const { root, depth } = metaOf(route);
  const destinations = destinationsOf(org, waiting);
  const at = destinations.findIndex((each) => each.root === root);
  return (
    <nav aria-label="Main" inert={org === null && waiting} data-phone-dock="">
      <div data-destinations="" style={placeOf(at, destinations.length)}>
        {destinations.map(({ root: each, label, icon: Glyph, to }) => {
          const current = each === root;
          return (
            <Link
              key={each}
              to={to}
              root
              // Under a destination without being it: a server is in Fleet, not Fleet itself.
              aria-current={current ? (depth === 0 ? "page" : "true") : undefined}
              onClick={(event) => {
                if (!current || depth > 0 || opensElsewhere(event)) return;
                event.preventDefault();
                onTop();
              }}
            >
              <span className="relative">
                <Glyph aria-hidden />
                {each === "settings" && update ? (
                  <span
                    aria-hidden
                    className="absolute -top-0.5 -right-1 size-2 rounded-full bg-info"
                  />
                ) : null}
              </span>
              {label}
              {each === "settings" && update ? <span className="sr-only">, 1 update</span> : null}
            </Link>
          );
        })}
      </div>
      {org === null && !waiting ? null : (
        <button
          type="button"
          className="focus-ring"
          aria-label="Jump to server"
          aria-haspopup="dialog"
          data-search-trigger=""
          onClick={jump}
        >
          <Search aria-hidden />
        </button>
      )}
    </nav>
  );
}
