import { Button } from "./Button.tsx";

export function LoadMore({
  query,
  keepRefresh = false,
}: {
  /**
   * Waits for a refresh under way, which rereads every loaded page, rather than cancel it and lose
   * what it brings. Not for feeds whose events refresh them back to back: paging would starve.
   */
  readonly keepRefresh?: boolean;
  readonly query: {
    readonly hasNextPage: boolean;
    readonly isFetching: boolean;
    readonly isFetchingNextPage: boolean;
    readonly fetchNextPage: (options?: { readonly cancelRefetch?: boolean }) => Promise<unknown>;
  };
}) {
  if (!query.hasNextPage) return null;
  return (
    <div className="border-t border-border p-2 text-center">
      <Button
        size="sm"
        variant="ghost"
        className="pointer-coarse:min-h-10"
        loading={query.isFetchingNextPage}
        disabled={keepRefresh && query.isFetching}
        onClick={() =>
          void (keepRefresh ? query.fetchNextPage({ cancelRefetch: false }) : query.fetchNextPage())
        }
      >
        Load more
      </Button>
    </div>
  );
}
