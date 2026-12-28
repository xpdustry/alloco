/** Every tool clients list; each domain in `tools/` holds its definitions beside its handlers. */
import { Toolkit } from "effect/ai";

import * as Access from "#tools/AccessTools.ts";
import * as Backups from "#tools/BackupTools.ts";
import * as Builds from "#tools/BuildTools.ts";
import * as Places from "#tools/CatalogTools.ts";
import * as Config from "#tools/ConfigTools.ts";
import * as Files from "#tools/FileTools.ts";
import * as History from "#tools/HistoryTools.ts";
import * as Operations from "#tools/OperationTools.ts";
import * as Runtime from "#tools/RuntimeTools.ts";
import * as System from "#tools/SystemTools.ts";
import { combineBundles } from "#tools/ToolHelpers.ts";

export {
  BUILD_PAGE,
  CHECK_BOUNDS,
  MAX_LOG_LINES,
  MAX_TEXT_CHARS,
  type Refused,
} from "#tools/ToolHelpers.ts";

/** Every tool, in the order clients list them; `Toolkit.make` keeps one tool of a repeated name. */
const registry = combineBundles([
  Places,
  Runtime,
  Files,
  Config,
  Operations,
  Backups,
  Builds,
  History,
  Access,
  System,
]);

export const { definitions } = registry;
export const registryHandlers = registry.handlers;

export const tools = Toolkit.make(...definitions);
