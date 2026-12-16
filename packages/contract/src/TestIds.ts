/**
 * What tests mint with. Every test file mints short IDs from a counter in memory, through the real
 * scramble, as the node does; `ALLOCO_TEST_IDS=long` mints the long IDs rows made before them still
 * carry, to show those keep working.
 */
import * as Ids from "./Ids.ts";

/** From here on, `Ids.make` mints short IDs from a counter of this process's own. */
export const useShortIds = (start?: number) => {
  Ids.mintWith(Ids.counted(Ids.inMemory(start)));
};

/** From here on, `Ids.make` mints long IDs, as releases before short IDs did. */
export const useLongIds = () => {
  Ids.mintWith(Ids.unprefixed());
};
