import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import * as Schema from "effect/Schema";

import * as Console from "../Console.ts";
import * as Exec from "../Exec.ts";
import { Authentication } from "./Authentication.ts";
import { EngineRefusals, Query, SharedRefusals, UnitParams } from "./Endpoints.ts";

export class ConsoleGroup extends HttpApiGroup.make("console")
  .add(
    HttpApiEndpoint.post("sendConsoleCommand", "/units/:unitId/console/commands", {
      params: UnitParams,
      payload: Console.ConsoleCommand,
      success: Console.ConsoleCommandSent,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.get("readConsoleOutput", "/units/:unitId/console/output", {
      params: UnitParams,
      query: {
        after: Schema.optional(Query.seq).annotate({
          description: "Return lines after this `seq`, oldest first.",
        }),
        before: Schema.optional(Query.seq).annotate({
          description:
            "Return the newest lines before this `seq` (down to `after` if set), oldest first. Pass `oldestSeq` to page backwards; receiving fewer than `limit` lines means no older lines remain.",
        }),
        limit: Schema.optional(Query.outputLimit),
      },
      success: Console.ConsoleOutput,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.post("execInUnit", "/units/:unitId/exec", {
      params: UnitParams,
      payload: Exec.ExecRequest,
      success: Exec.ExecResult,
      error: EngineRefusals,
    }),
  )
  .middleware(Authentication) {}
