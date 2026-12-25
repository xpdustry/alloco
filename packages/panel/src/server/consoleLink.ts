import type { Catalog, Ids } from "@alloco/contract";
import type { Html } from "effect/ui/html";

import { paths } from "../navigation/routes.ts";
import { Link } from "../ui/Link.ts";

const CONSOLE = { label: "Console", canType: true, expand: "Open full console" } as const;
const LOGS = { label: "Logs", canType: false, expand: "Open full logs" } as const;

/** What the runtime reports, including false, comes before what the recipe and the kind suggest. */
export const consoleOf = (unit: Pick<Catalog.Unit, "runtime" | "config" | "kind">) =>
  (unit.runtime.console ?? unit.config?.process?.console ?? unit.kind === "game") ? CONSOLE : LOGS;

export const consoleLink = <M>(h: Html.H<M>, unit: Catalog.Unit, orgId: Ids.OrgId) =>
  Link(h, paths.server(unit.id, "console", orgId)).attr(
    "aria-label",
    `${consoleOf(unit).label} for ${unit.name}`,
  );
