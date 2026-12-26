/** Every tool clients list; each domain in `tools/` holds its definitions beside its handlers. */
import { Toolkit } from "effect/ai";

import * as Access from "#tools/AccessTools.ts";
import * as Backups from "#tools/BackupTools.ts";
import * as Builds from "#tools/BuildTools.ts";
import * as Places from "#tools/CatalogTools.ts";
import * as Config from "#tools/ConfigTools.ts";
import * as Files from "#tools/FileTools.ts";
import * as History from "#tools/HistoryTools.ts";
import * as Mods from "#tools/ModTools.ts";
import * as Operations from "#tools/OperationTools.ts";
import * as Runtime from "#tools/RuntimeTools.ts";
import * as System from "#tools/SystemTools.ts";

export {
  BUILD_PAGE,
  CHECK_BOUNDS,
  MAX_LOG_LINES,
  MAX_TEXT_CHARS,
  type Refused,
} from "#tools/ToolHelpers.ts";

/** Every tool, in the order clients list them; `Toolkit.make` keeps one tool of a repeated name. */
export const definitions = [
  ...Places.definitions,
  ...Runtime.definitions,
  ...Files.definitions,
  ...Config.definitions,
  ...Operations.definitions,
  ...Backups.definitions,
  ...Mods.definitions,
  ...Builds.definitions,
  ...History.definitions,
  ...Access.definitions,
  ...System.definitions,
] as const;

export const tools = Toolkit.make(...definitions);
