import { useStopViewing } from "../api/people.ts";
import { Button } from "../ui/Button.tsx";
import { Icon } from "../ui/Icons.tsx";
import { Clock } from "../ui/Time.tsx";
import { useMe } from "./me.ts";

/** Stays above every page while the session sees the node as someone else. */
export function ViewingBanner() {
  const { person, viewing } = useMe();
  const stop = useStopViewing();
  if (!viewing) return null;
  return (
    <section
      aria-label="Viewing as someone else"
      className="relative z-20 shrink-0 border-b border-info/30 bg-info/10 pt-safe md:rounded-t-xl"
    >
      <div className="flex min-h-10 items-center gap-2 px-4 py-1 text-sm">
        <Icon name="eye" className="size-4 shrink-0 text-info-foreground" />
        <p className="flex min-w-0 flex-1 whitespace-pre">
          Viewing as <strong className="truncate font-semibold">{person.username}</strong>,
          read-only
          <span className="text-muted-foreground max-sm:sr-only">
            {" until "}
            <Clock at={viewing.until} />
          </span>
        </p>
        <Button
          size="sm"
          className="shrink-0 pointer-coarse:h-11"
          loading={stop.isPending}
          onClick={() => stop.mutate()}
        >
          Exit
        </Button>
      </div>
    </section>
  );
}
