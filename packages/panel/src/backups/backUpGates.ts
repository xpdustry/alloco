import { CHECKING, useCapabilities, type Capability } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import { allOf } from "../org/gates.ts";

type Volume = Pick<Schemas["Volume"], "id" | "mounters">;

/**
 * What backing up `volume` takes: the backup itself, and restarting each server writing to it,
 * which the backup stops or pauses, then starts again. An export is such a backup too.
 */
const checksOf = (volume: Volume): ReadonlyArray<Schemas["Check"]> => [
  { action: "backup.create", targets: { volume: volume.id } },
  ...[...new Set(volume.mounters.filter((each) => !each.readOnly).map((each) => each.unitId))].map(
    (unit): Schemas["Check"] => ({ action: "power.restart", targets: { unit } }),
  ),
];

/** Whether the viewer may back up each of `volumes`, asked of everything the call takes. */
export const useBackUpGates = (volumes: ReadonlyArray<Volume>): ReadonlyArray<Capability> => {
  const asked = volumes.flatMap((volume, index) =>
    checksOf(volume).map((check) => ({ index, check })),
  );
  const decided = useCapabilities(asked.map(({ check }) => check));
  return volumes.map((_, index) =>
    allOf(decided.filter((_gate, at) => asked[at]?.index === index)),
  );
};

export const useBackUpGate = (volume: Volume): Capability =>
  useBackUpGates([volume])[0] ?? CHECKING;
