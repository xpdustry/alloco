import { useQueries, useQuery } from "@tanstack/react-query";

import { orgUsageQuery } from "../api/catalog.ts";
import type { Schemas } from "../api/client.ts";
import {
  answered,
  dataOf,
  failureOf,
  remoteOf,
  type Failure,
  type RemoteData,
} from "../api/remote.ts";
import { volumesQuery, volumeUsageQuery } from "../api/storage.ts";
import { useOrgUnits } from "../projects/orgUnits.ts";
import { isActive } from "../units/UnitState.tsx";
import {
  figsFromUsage,
  holdsByUnit,
  specialHoldsOf,
  type Figs,
  type OrgUsage,
  type ServerInput,
  type SpecialHold,
  type Unread,
  type VolumeInput,
} from "./usage.ts";

type Unit = Schemas["Unit"];

export interface ProjectUsage {
  readonly project: Schemas["Project"];
  readonly name: string;
  readonly figs: Figs;
  readonly serversFailed: Failure | null;
  readonly volumesFailed: Failure | null;
}

export interface Gap extends Failure, Unread {}

type Samples = ReadonlyMap<string, Schemas["MetricSample"]>;

/** What the breakdown is before any reading: who holds what, without what it uses. */
export const NO_SAMPLES: Samples = new Map();

const serverOf = (unit: Unit, samples: Samples): ServerInput => {
  const sample = samples.get(unit.id);
  return {
    id: unit.id,
    limits: unit.limits,
    running: isActive(unit.observedState),
    sample: sample !== undefined && sample.runId === unit.runtime.runId ? sample : undefined,
  };
};

export const useOrgUsage = (org: string) => {
  const orgUsage = useQuery(orgUsageQuery(org));
  const usageRead: RemoteData<OrgUsage> = remoteOf(orgUsage, (snapshot) => snapshot.usage);
  const { projects, rows } = useOrgUnits(org);
  const volumeReads = useQueries({
    queries: rows.map((row) => volumesQuery(row.project.id)),
    combine: (results) => results.map((result) => remoteOf(result, (data) => data.volumes)),
  });
  const volumeList = volumeReads.flatMap((read) => (answered(read) ? read.data : []));
  const volumeUsages = useQueries({
    queries: volumeList.map((volume) => ({ ...volumeUsageQuery(volume.id), retry: false })),
    combine: (results) => results.map((result) => remoteOf(result, (data) => data.usage.bytesUsed)),
  });
  const usedByVolume = new Map(volumeList.map((volume, index) => [volume.id, volumeUsages[index]]));
  const byUnit = usageRead.state === "loaded" ? holdsByUnit(usageRead.data.holds) : undefined;

  const volumeOf = (volume: Schemas["Volume"]): VolumeInput => {
    const read = usedByVolume.get(volume.id);
    return { capBytes: volume.capBytes, usedBytes: read === undefined ? undefined : dataOf(read) };
  };

  const unitNames = new Map(
    rows.flatMap((row) => (row.units ?? []).map((unit) => [unit.id, unit.name] as const)),
  );

  // A reading changes only what the servers use: it is applied where that shows, so a reading
  // renders those few figures rather than the whole tab.
  const holdingsAt = (samples: Samples): ReadonlyArray<ProjectUsage> =>
    rows.map((row, index) => {
      const volumes = dataOf(volumeReads[index] ?? { state: "loading" });
      const units = row.units;
      return {
        project: row.project,
        name: row.project.name,
        figs: figsFromUsage(
          units?.map((unit) => serverOf(unit, samples)),
          volumes?.map(volumeOf),
          byUnit,
        ),
        serversFailed: failureOf([row.read]),
        volumesFailed: failureOf([volumeReads[index] ?? { state: "loading" }]),
      };
    });
  const holdings = holdingsAt(NO_SAMPLES);

  const projectsGap: ReadonlyArray<Gap> =
    projects.data === undefined && projects.isError
      ? [
          {
            kind: "projects",
            owner: "",
            error: projects.error,
            retry: () => void projects.refetch(),
          },
        ]
      : [];

  const gaps: ReadonlyArray<Gap> = [
    ...projectsGap,
    ...holdings.flatMap((holding) => {
      const servers = holding.serversFailed;
      return [
        ...(servers === null
          ? []
          : [{ ...servers, kind: "servers" as const, owner: holding.name }]),
        ...(holding.volumesFailed === null
          ? []
          : [{ ...holding.volumesFailed, kind: "volumes" as const, owner: holding.name }]),
      ];
    }),
    ...volumeList.flatMap((volume, index) => {
      const failure = failureOf([volumeUsages[index] ?? { state: "loading" }]);
      return failure === null ? [] : [{ ...failure, kind: "usage" as const, owner: volume.name }];
    }),
  ];

  const special: ReadonlyArray<SpecialHold> =
    usageRead.state === "loaded" ? specialHoldsOf(usageRead.data.holds, unitNames) : [];

  const breakdownSettled = [...rows.map((row) => row.read), ...volumeReads, ...volumeUsages].every(
    (read) => read.state !== "loading",
  );

  return { projects, usageRead, holdingsAt, gaps, special, breakdownSettled };
};
