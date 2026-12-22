/** Every tool clients list; each domain in `tools/` holds its definitions beside its handlers. */
import { Toolkit } from "effect/ai";

import * as Access from "./tools/Access.ts";
import * as Backups from "./tools/Backups.ts";
import * as Builds from "./tools/Builds.ts";
import * as Config from "./tools/Config.ts";
import * as Files from "./tools/Files.ts";
import * as History from "./tools/History.ts";
import * as Operations from "./tools/Operations.ts";
import * as Places from "./tools/Places.ts";
import * as Runtime from "./tools/Runtime.ts";
import * as System from "./tools/System.ts";

export {
  BUILD_PAGE,
  CHECK_BOUNDS,
  MAX_LOG_LINES,
  MAX_TEXT_CHARS,
  type Refused,
} from "./tools/Shared.ts";

/** Every tool, in the order clients list them; `Toolkit.make` keeps one tool of a repeated name. */
export const definitions = [
  ...Places.definitions,
  ...Runtime.definitions,
  ...Files.definitions,
  ...Config.definitions,
  ...Operations.definitions,
  ...Backups.definitions,
  ...Builds.definitions,
  ...History.definitions,
  ...Access.definitions,
  ...System.definitions,
] as const;

export const tools = Toolkit.make(...definitions);
