import * as Layer from "effect/Layer";

import { UnitDeployApiLive } from "./unitDeployApi.ts";
import { UnitManagedFilesApiLive } from "./unitManagedFilesApi.ts";
import { UnitNetworkLive } from "./unitNetworkApi.ts";
import { UnitRecipeApiLive } from "./unitRecipeApi.ts";
import { SaveUnit, UnitContextLive, UnitSectionsClient } from "./unitSectionsApi.ts";
import { UnitVariablesApiLive } from "./unitVariablesApi.ts";

export const UnitDeployLive = Layer.mergeAll(
  UnitContextLive,
  UnitDeployApiLive,
  UnitNetworkLive,
  UnitRecipeApiLive,
  UnitVariablesApiLive,
  UnitManagedFilesApiLive,
  SaveUnit.layerLasting,
).pipe(Layer.provide(UnitSectionsClient.layer));
