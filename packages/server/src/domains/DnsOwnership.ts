import type { FoundRecord, LiveRecord } from "./CloudflareDns.ts";

interface Row {
  readonly id: string;
  readonly type: string;
  readonly name: string;
  readonly created_at: number;
}

export const markerOf = (installation: string, row: string) => `alloco ${installation} ${row}`;

export interface Located {
  readonly _tag: "tracked" | "adopted";
  readonly id: string;
}

export const locate = (
  installation: string,
  row: Row,
  found: ReadonlyArray<FoundRecord>,
  retiring: boolean,
  at: number,
) => {
  const match = found.find(
    (candidate) =>
      candidate.type === row.type &&
      candidate.name === row.name &&
      candidate.comment === markerOf(installation, row.id),
  );
  if (match !== undefined) return { _tag: "adopted", id: match.id } as const;
  if (!retiring) return { _tag: "create" } as const;
  // A timed-out create may still appear in the zone listing.
  return at - row.created_at >= 86_400_000
    ? ({ _tag: "forget" } as const)
    : ({ _tag: "pending" } as const);
};

export const owns = (installation: string, row: Row, located: Located, live: LiveRecord) =>
  live.comment === markerOf(installation, row.id) ||
  (located._tag === "tracked" && live.comment === `alloco ${row.id}`);
