import * as Layer from "effect/Layer";

import { UnitManagedFilesApiLive } from "../../files/unitManagedFilesApi.ts";
import { UnitVariablesApiLive } from "../../variables/unitVariablesApi.ts";
import { UnitNetworkLive } from "../network/unitNetworkApi.ts";
import { UnitRecipeApiLive } from "./unitRecipeApi.ts";
import { SaveUnit, UnitContextLive, UnitSectionsClient } from "./unitSectionsApi.ts";

export const UnitDeployLive = Layer.mergeAll(
  UnitContextLive,
  UnitNetworkLive,
  UnitRecipeApiLive,
  UnitVariablesApiLive,
  UnitManagedFilesApiLive,
  SaveUnit.layerLasting,
).pipe(Layer.provide(UnitSectionsClient.layer));
