/** The end of a list read newest first: it reads the next older page as it nears the screen. */
import { Button } from "./Button.tsx";
import { Spinner } from "./shadcn/spinner.tsx";

export interface Pages {
  readonly hasNextPage: boolean;
  readonly isFetchingNextPage: boolean;
  readonly isFetchNextPageError: boolean;
  readonly fetchNextPage: () => Promise<unknown>;
}

/** Reads the next older page once the list's end nears the scroll container's edge. */
function NextPage({ pages, noun }: { readonly pages: Pages; readonly noun: string }) {
  const watch = (node: HTMLDivElement | null) => {
    if (node === null) return;
    const observer = new IntersectionObserver(
      ([seen]) => {
        if (seen?.isIntersecting === true && !pages.isFetchingNextPage) void pages.fetchNextPage();
      },
      { root: node.closest('[data-slot="scroll-area-viewport"]'), rootMargin: "240px" },
    );
    observer.observe(node);
    return () => observer.disconnect();
  };
  return (
    <div
      ref={watch}
      className="flex h-10 items-center justify-center gap-2 border-t text-2xs text-muted-foreground"
    >
      {pages.isFetchingNextPage ? (
        <>
          <Spinner className="size-3.5" />
          Loading older {noun}
        </>
      ) : null}
    </div>
  );
}

export function OlderPages({
  pages,
  noun,
  end,
}: {
  readonly pages: Pages;
  /** What the list holds, plural: `lines`. */
  readonly noun: string;
  /** Said once nothing older is kept. */
  readonly end: string;
}) {
  if (pages.isFetchNextPageError) {
    return (
      <div className="flex items-center justify-center gap-2 border-t px-3 py-2 text-xs text-muted-foreground">
        Could not load older {noun}.
        <Button size="xs" variant="outline" onClick={() => void pages.fetchNextPage()}>
          Retry
        </Button>
      </div>
    );
  }
  if (pages.hasNextPage) return <NextPage pages={pages} noun={noun} />;
  return <p className="border-t px-3 py-2.5 text-center text-2xs text-muted-foreground">{end}</p>;
}
