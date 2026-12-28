import type { Catalog, Ids, Runtime } from "@alloco/contract";

type UnitMount = Catalog.UnitMount;

export const mountPath = (typed: string) => {
  const path = typed.trim();
  return path.length > 1 ? path.replace(/\/+$/u, "") : path;
};

export const mountPathProblem = (typed: string, others: ReadonlyArray<UnitMount>) => {
  const path = mountPath(typed);
  if (!path.startsWith("/")) return "The mount path must start with /.";
  return others.some(({ target }) => mountPath(target) === path)
    ? "Another volume is already mounted at this path."
    : null;
};

export const mountInputs = (
  mounts: ReadonlyArray<Pick<UnitMount, "volumeId" | "target" | "readOnly">>,
): ReadonlyArray<Catalog.MountInput> =>
  mounts.map(({ volumeId, target, readOnly }) => ({
    volumeId,
    target: mountPath(target),
    ...(readOnly ? { readOnly: true } : {}),
  }));

export const mountsWithout = (unit: Catalog.Unit, volumeId: Ids.VolumeId) =>
  (unit.config?.mounts ?? []).filter((mount) => mount.volumeId !== volumeId);

export const mountableVolumes = (
  volumes: ReadonlyArray<Runtime.Volume>,
  mounts: ReadonlyArray<UnitMount>,
) =>
  volumes
    .filter(({ id }) => !mounts.some(({ volumeId }) => volumeId === id))
    .toSorted(
      (one, other) =>
        Number(one.mounters.length > 0) - Number(other.mounters.length > 0) ||
        one.name.localeCompare(other.name),
    );

export const mountersWords = ({ mounters }: Runtime.Volume) => {
  const [first, ...others] = mounters;
  if (first === undefined) return "Not mounted";
  return `Mounted on ${first.unitName}${others.length === 0 ? "" : ` and ${others.length} more`}`;
};

export const whenMounted = ({ name, observedState }: Catalog.Unit) =>
  `Applies when ${name} ${observedState === "running" ? "restarts" : "starts"}.`;
