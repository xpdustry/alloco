import * as Effect from "effect/Effect";
import { AsyncResult } from "effect/reactivity";
import * as Stream from "effect/Stream";
import type { Query } from "effect/ui";

import { ListTokens } from "../account/shared/accountOrgNodeApi.ts";
import { GetUnit } from "../api/queries.ts";
import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import { GetProject, GetRecipe } from "../api/sharedQueries.ts";
import type { Route } from "../navigation/routes.ts";
import { loadScreen } from "./screens.ts";

const HOLD = "500 millis";

const settled = <A, E, R>(read: Stream.Stream<AsyncResult.AsyncResult<A, E>, never, R>) =>
  Stream.filter(
    read,
    (result) => AsyncResult.isFailure(result) || retainedQueryValue(result) !== null,
  );

/** Reads what the heading of a route's screen says. Every other heading is fixed. */
const headingOf = (
  route: Route,
): Stream.Stream<unknown, never, Query.Cache | GetProject | GetRecipe | GetUnit | ListTokens> => {
  if (route._tag === "Project")
    return settled(GetProject.changes({ params: { projectId: route.projectId } }));
  if (route._tag === "Server")
    return settled(GetUnit.changes({ params: { unitId: route.unitId } }));
  if (route._tag === "Recipe")
    return settled(GetRecipe.changes({ params: { recipeId: route.recipeId } }));
  if (route._tag === "AgentToken") return settled(ListTokens.changes({}));
  return Stream.succeed(true);
};

/**
 * Says when a screen can show its heading, or has taken too long. The heading stays watched after
 * that, as a failed read is forgotten with its last watcher and would be sent again.
 */
export const arrivalAt = (route: Route, { within }: { readonly within: boolean }) =>
  Stream.suspend(() => {
    const { screen, section } = loadScreen(route);
    return headingOf(route).pipe(
      Stream.mapEffect(() => Effect.promise(() => (within ? section : screen))),
      Stream.merge(Stream.fromEffect(Effect.sleep(HOLD))),
    );
  });
