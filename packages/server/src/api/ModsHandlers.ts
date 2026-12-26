import { Api } from "@alloco/contract";
import * as Effect from "effect/Effect";
import { HttpServerResponse } from "effect/http";
import { HttpApiBuilder } from "effect/http-api";

import { Mods } from "#mods/ModsService.ts";

import { call } from "./HandlerContext.ts";
import { MEDIA_POLICY } from "./HttpSecurity.ts";
import { concealed } from "./ProblemMap.ts";

export const layer = HttpApiBuilder.group(
  Api,
  "mods",
  Effect.fn("Mods.handlers")(function* (handlers) {
    const mods = yield* Mods;
    return handlers
      .handle("listMods", ({ params }) =>
        call(mods.list, params.unitId).pipe(concealed(params.unitId)),
      )
      .handle("searchMods", ({ params, query }) =>
        call(mods.catalog, params.unitId, query.query ?? "").pipe(concealed(params.unitId)),
      )
      .handle("checkModUpdates", ({ params }) =>
        call(mods.checkUpdates, params.unitId).pipe(concealed(params.unitId)),
      )
      .handle("changeMods", ({ params, payload }) =>
        call(mods.change, params.unitId, payload).pipe(concealed(params.unitId)),
      )
      .handle("modIcon", ({ params }) =>
        call((principal) =>
          Effect.map(mods.icon(principal, params.unitId, `${params.owner}/${params.name}`), (png) =>
            HttpServerResponse.uint8Array(png, {
              contentType: "image/png",
              headers: {
                "cache-control": "private, max-age=86400",
                "content-security-policy": MEDIA_POLICY,
                "x-content-type-options": "nosniff",
              },
            }),
          ),
        ).pipe(concealed(params.unitId)),
      );
  }),
);
