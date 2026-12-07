import { useInfiniteQuery } from "@tanstack/react-query";

import { historyQuery } from "../api/operations.ts";
import { Card } from "../ui/Card.tsx";
import { EmptyState } from "../ui/EmptyState.tsx";
import { Loaded } from "../ui/Loaded.tsx";
import { LoadMore } from "../ui/LoadMore.tsx";
import { Feed, type UnitNames } from "./Feed.tsx";

export function HistoryList({
  scope,
  units,
  here,
}: {
  readonly scope: string;
  readonly units: UnitNames;
  readonly here?: string;
}) {
  const history = useInfiniteQuery(historyQuery(scope));
  return (
    <Card>
      <Loaded query={history} className="m-3">
        {(data) => {
          const entries = data.pages.flatMap((page) => page.entries);
          return entries.length === 0 ? (
            <EmptyState icon="history" title="No activity yet" />
          ) : (
            <div className="p-4">
              <Feed
                entries={entries}
                units={units}
                expand
                {...(here === undefined ? {} : { here })}
              />
            </div>
          );
        }}
      </Loaded>
      <LoadMore query={history} />
    </Card>
  );
}
