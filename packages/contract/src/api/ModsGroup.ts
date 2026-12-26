import { HttpApiEndpoint, HttpApiGroup, HttpApiSchema } from "effect/http-api";
import * as Schema from "effect/Schema";

import * as Mods from "../Mods.ts";
import { Authentication } from "./Authentication.ts";
import { EngineRefusals, UnitParams } from "./Endpoints.ts";

export class ModsGroup extends HttpApiGroup.make("mods")
  .add(
    HttpApiEndpoint.get("listMods", "/units/:unitId/mods", {
      params: UnitParams,
      success: Mods.ModList,
      error: EngineRefusals,
    }),
    HttpApiEndpoint.get("searchMods", "/units/:unitId/mods/catalog", {
      params: UnitParams,
      query: {
        query: Schema.optional(
          Schema.String.check(Schema.isMaxLength(100)).annotate({
            description: "Words to look for in names, authors and descriptions.",
          }),
        ),
      },
      success: Mods.ModCatalog,
      error: EngineRefusals,
    }),
    HttpApiEndpoint.get("checkModUpdates", "/units/:unitId/mods/updates", {
      params: UnitParams,
      success: Mods.ModList,
      error: EngineRefusals,
    }),
    HttpApiEndpoint.post("changeMods", "/units/:unitId/mods/changes", {
      params: UnitParams,
      payload: Mods.ModChange,
      success: Mods.ModList,
      error: EngineRefusals,
    }),
    HttpApiEndpoint.get("modIcon", "/units/:unitId/mods/icons/:owner/:name", {
      params: {
        ...UnitParams,
        owner: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9-]{1,39}$/u)),
        name: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/u)),
      },
      success: Schema.Uint8Array.pipe(HttpApiSchema.asUint8Array({ contentType: "image/png" })),
      error: EngineRefusals,
    }),
  )
  .middleware(Authentication) {}
