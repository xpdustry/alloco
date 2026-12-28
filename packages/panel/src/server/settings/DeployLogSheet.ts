import { Component } from "effect/ui";

import { BuildLogSheet } from "../../projects/BuildLogSheet.ts";
import { projectsRecipesLayer } from "../../projects/projectsRecipesApi.ts";

export const DeployLogSheet = BuildLogSheet.pipe(Component.provide(projectsRecipesLayer));
