/** Looks up the parent a route needs, so a command takes only the ID it acts on. */
import { Ids, type Resources } from "@alloco/contract";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type * as Client from "./ApiClient.ts";

const parent = <T>(schema: Schema.Codec<T, string>) => {
  const decode = Schema.decodeUnknownEffect(schema);
  return (api: Client.V1, id: Resources.ChildId) =>
    api.catalog
      .getResourceParent({ params: { resourceId: id } })
      .pipe(Effect.flatMap(({ parentId }) => decode(parentId)));
};

/** The unit of a port, domain, managed file or run. */
export const unitOf = parent(Ids.UnitId);
/** The organisation of an integration, backup policy, role or port range. */
export const orgOf = parent(Ids.OrgId);
