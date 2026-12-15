import { ALLOWED, type Capability, deniedBecause } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";

type Volume = Schemas["Volume"];
type Unit = Schemas["Unit"];
type UnitMount = Schemas["UnitMount"];
type MountInput = Schemas["MountInput"];

export const cleanTarget = (target: string): string => {
  const trimmed = target.trim();
  return trimmed.length > 1 ? trimmed.replace(/\/+$/u, "") : trimmed;
};

export const mountableVolumes = (
  volumes: ReadonlyArray<Volume>,
  projectId: string,
  currentMounts: ReadonlyArray<Pick<UnitMount, "volumeId">>,
): ReadonlyArray<Volume> => {
  const already = new Set(currentMounts.map((mount) => mount.volumeId));
  return volumes
    .filter((volume) => volume.projectId === projectId && !already.has(volume.id))
    .toSorted(
      (a, b) =>
        Number(a.mounters.length > 0) - Number(b.mounters.length > 0) ||
        a.name.localeCompare(b.name),
    );
};

export const targetProblem = (
  raw: string,
  currentMounts: ReadonlyArray<Pick<UnitMount, "target">>,
): string | null => {
  const target = cleanTarget(raw);
  if (target === "" || !target.startsWith("/")) return "Mount path must start with /.";
  if (currentMounts.some((mount) => cleanTarget(mount.target) === target)) {
    return "Another volume is already mounted at this path.";
  }
  return null;
};

const mountInputsOf = (mounts: ReadonlyArray<UnitMount>): Array<MountInput> =>
  mounts.map((mount) => ({
    volumeId: mount.volumeId,
    target: mount.target,
    ...(mount.readOnly ? { readOnly: true } : {}),
  }));

const withMount = (
  current: ReadonlyArray<UnitMount>,
  added: { readonly volumeId: string; readonly target: string; readonly readOnly: boolean },
): Array<MountInput> => [
  ...mountInputsOf(current),
  {
    volumeId: added.volumeId,
    target: cleanTarget(added.target),
    ...(added.readOnly ? { readOnly: true } : {}),
  },
];

export const withoutMount = (
  current: ReadonlyArray<UnitMount>,
  volumeId: string,
): Array<MountInput> => mountInputsOf(current.filter((mount) => mount.volumeId !== volumeId));

const withMountReadOnly = (
  current: ReadonlyArray<UnitMount>,
  volumeId: string,
  readOnly: boolean,
): Array<MountInput> =>
  current.map((mount) => {
    const nextReadOnly = mount.volumeId === volumeId ? readOnly : mount.readOnly;
    return {
      volumeId: mount.volumeId,
      target: mount.target,
      ...(nextReadOnly ? { readOnly: true } : {}),
    };
  });

export const withMountTarget = (
  current: ReadonlyArray<UnitMount>,
  volumeId: string,
  target: string,
): Array<MountInput> =>
  mountInputsOf(
    current.map((mount) =>
      mount.volumeId === volumeId ? { ...mount, target: cleanTarget(target) } : mount,
    ),
  );

export const moveProblem = (
  raw: string,
  current: string,
  currentMounts: ReadonlyArray<Pick<UnitMount, "target">>,
): string | null => {
  if (cleanTarget(raw) === cleanTarget(current)) {
    return "Enter a different path from the current one.";
  }
  return targetProblem(
    raw,
    currentMounts.filter((mount) => cleanTarget(mount.target) !== cleanTarget(current)),
  );
};

export interface MountEdit {
  readonly title: string;
  readonly mounts: Array<MountInput>;
}

type Named = Pick<Volume, "id" | "name">;

export const mountEdit = (
  volume: Named,
  currentMounts: ReadonlyArray<UnitMount>,
  added: { readonly target: string; readonly readOnly: boolean },
): MountEdit => ({
  title: `Mount ${volume.name} at ${cleanTarget(added.target)}`,
  mounts: withMount(currentMounts, { volumeId: volume.id, ...added }),
});

export const readOnlyEdit = (
  volume: Named,
  readOnly: boolean,
  currentMounts: ReadonlyArray<UnitMount>,
): MountEdit => ({
  title: readOnly ? `Make ${volume.name} read-only` : `Make ${volume.name} writable`,
  mounts: withMountReadOnly(currentMounts, volume.id, readOnly),
});

export const unmountEdit = (volume: Named, currentMounts: ReadonlyArray<UnitMount>): MountEdit => ({
  title: `Unmount ${volume.name}`,
  mounts: withoutMount(currentMounts, volume.id),
});

export const moveEdit = (
  volume: Named,
  currentMounts: ReadonlyArray<UnitMount>,
  target: string,
): MountEdit => ({
  title: `Move ${volume.name} to ${cleanTarget(target)}`,
  mounts: withMountTarget(currentMounts, volume.id, target),
});

/** Prefer the matching server and path for shared volumes. On the server tab
 * the mount shown must agree with the configuration used by its actions. */
export const volumeRows = (
  volumes: ReadonlyArray<Volume>,
  server: { readonly id: string; readonly mounts: ReadonlyArray<UnitMount> } | undefined,
  search: string,
) => {
  const needle = search.trim().toLowerCase();
  const mounts = new Map(server?.mounts.map((mount) => [mount.volumeId, mount]));
  const scoped = volumes.flatMap((volume) => {
    if (server === undefined) return [{ volume, mounters: volume.mounters, mount: undefined }];
    const current = volume.mounters.find((each) => each.unitId === server.id);
    if (current === undefined) return [];
    const mount = mounts.get(volume.id);
    const mounter =
      mount === undefined
        ? current
        : { ...current, target: mount.target, readOnly: mount.readOnly };
    return [{ volume, mounters: [mounter], mount }];
  });
  const rows = scoped.flatMap(({ volume, mounters, mount }) => {
    const match = mounters.find(
      (each) =>
        each.target.toLowerCase().includes(needle) ||
        (server === undefined && each.unitName.toLowerCase().includes(needle)),
    );
    if (match === undefined && !volume.name.toLowerCase().includes(needle)) return [];
    return [{ volume, mounter: match ?? mounters[0], mount }];
  });
  return { count: scoped.length, rows };
};

const NO_CONFIG: Capability = deniedBecause(
  "You don't have permission to read this server's configuration, so mounts cannot be edited.",
);

const NO_PROCESS: Capability = deniedBecause(
  "This server has no configured process to mount volumes on yet.",
);

export const mountGateOf = (
  config: Pick<NonNullable<Unit["config"]>, "process"> | null,
  unitUpdate: Capability,
) => {
  if (config === null) return NO_CONFIG;
  return config.process === null ? NO_PROCESS : unitUpdate;
};

const OPEN: Capability = ALLOWED;

const READING_VOLUMES: Capability = {
  state: "checking",
  allowed: false,
  reason: "Loading project volumes…",
};

export const volumesGateOf = (query: {
  readonly isError: boolean;
  readonly data: unknown;
}): Capability => {
  if (query.isError) {
    return deniedBecause("Could not load project volumes.");
  }
  return query.data === undefined ? READING_VOLUMES : OPEN;
};

export const stuckOf = (mountGate: Capability, addGate: Capability) =>
  mountGate.allowed && addGate.state === "denied" ? addGate.reason : null;
