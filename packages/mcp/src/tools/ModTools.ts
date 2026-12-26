import { Mods } from "@alloco/contract";
import { Toolkit } from "effect/ai";
import * as Schema from "effect/Schema";

import { CHANGES, READS, UnitId, type V1, call, change, changed, tool } from "./ToolHelpers.ts";

export const definitions = [
  tool("alloco_mods_list", READS, {
    description:
      "List every mod in a Mindustry server's mods folder with its sha256. `source` says where alloco downloaded those exact bytes from, and `source.update` a different version in the Mindustry mod list. `restartNeeded` says the folder changed since the server started. Fails with `mods_off` until the mod manager is on: a recipe turns it on, otherwise set `mods` with alloco_unit_edit.",
    parameters: Schema.Struct({ unitId: UnitId }),
    success: Mods.ModList,
  }),
  tool("alloco_mods_search", READS, {
    description:
      "Search the Mindustry mod list. Players must install a server's content mods at the same version to join. `fit` compares the mod's minimum game build with the server's.",
    parameters: Schema.Struct({ unitId: UnitId, query: Schema.optionalKey(Schema.String) }),
    success: Mods.ModCatalog,
  }),
  tool("alloco_mods_check_updates", READS, {
    description:
      "The list from alloco_mods_list, compared with a fresh Mindustry mod list. Some mods never change the version the list reads, so an update with alloco_mods_change can still find a newer release.",
    parameters: Schema.Struct({ unitId: UnitId }),
    success: Mods.ModList,
  }),
  tool("alloco_mods_change", CHANGES, {
    description:
      "Install, update, turn off, turn on or remove one mod. Install takes a repository from alloco_mods_search and never replaces a file. The others take a file name and its sha256 from alloco_mods_list, and refuse when the file has changed since. Update needs a `source`. Restart the server to load the change.",
    parameters: Schema.Struct({ unitId: UnitId, change: Mods.ModChange }),
    success: changed(Mods.ModList),
  }),
] as const;

const toolkit = Toolkit.make(...definitions);

export const handlers = (api: V1) =>
  toolkit.of({
    alloco_mods_list: ({ unitId }) => call(api.mods.listMods({ params: { unitId } })),
    alloco_mods_search: ({ unitId, ...query }) =>
      call(api.mods.searchMods({ params: { unitId }, query })),
    alloco_mods_check_updates: ({ unitId }) =>
      call(api.mods.checkModUpdates({ params: { unitId } })),
    alloco_mods_change: ({ unitId, change: payload }) =>
      change(api.mods.changeMods({ params: { unitId }, payload })),
  });
